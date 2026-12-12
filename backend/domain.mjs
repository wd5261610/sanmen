import { schemas } from './schema.mjs';
import { refundPromotionPrincipal } from './group-promotion-payments.mjs';
import { isPromotion, isCashPromotion, isActivePromotion, promotionCashPolicy } from './group-promotion.mjs';
import { isSpecialPackageProduct, isSpecialPackageItem, specialPackagePaymentRule, specialPackageCashPolicy, specialPackagePolicy, specialPackageRates, specialPackageBoostRates, specialPackageElectronicPercent, specialPackageMixedModel, specialPackageCashModel, offlineTransferAllowed } from './special-package.mjs';
import { checkoutArea, checkoutPolicy, isConsumptionProduct, consumptionProductIds, discoverProductIds, discoverModel, discoverCashModel, savingsCashModel, savingsPolicy, savingsElectronicPercent, discoverPolicy, discoverElectronicPercent, consumptionModel, consumptionCashModel, consumptionElectronicPercent, barterArea, isBarterProduct, isDiscoverProduct, areaLabel } from './consumption-rules.mjs';
import { assertBarterPurchasable, settleBarterOrder, reverseBarterRewards, isBarterOrder, merchantsKind as barterMerchantsKind, merchantStatusLabels as barterMerchantStatusLabels } from './barter.mjs';
// 多店分账：订单完成时按店铺留成记一条台账。只记账不划款，不影响既有资金链路。
import { createOrderSettlement } from './merchant-onboarding.mjs';
import { refundConsumptionPayment } from './consumption-checkout.mjs';
import { reversePackageCashConversion, settlePackageCashConversionSafely } from './package-cash-conversion.mjs';
import { reportingPolicy, reportingProduct, formatReportingPoints, grantReportingPointsSafely, reverseReportingPoints, reportingModel, reportingModelFor, reportingRatesFor } from './reporting-points.mjs';
import { formatAccount } from './account-amount.mjs';
import { pickupForbidden } from './fulfillment-rules.mjs';
// 分区运费（极兔价）：address 里只有一整串地址，省份要拆出来才能定价。
import { freightFor, barterFreightCents } from './freight-zones.mjs';
import { parseRegion } from './express-shipping.mjs';
import { randomDiscountCentsFor, randomDiscountEnabled } from './random-discount.mjs';
import { pickupEligibleItems, promotionPickupItems, isPickupOrder, ensurePickupCode, pickupSnapshot, pickupPoints } from './pickup.mjs';
import { rebateSnapshot, referralSnapshot, normalizeRebateBps, settleReferralRewards, reverseReferralRewards } from './discover-referral.mjs';
import { queueShippingUpload } from './shipping-state.mjs';
import { buildDeliverySettlement } from './delivery-settlement.mjs';
import { releaseVouchers } from './voucher-reservation.mjs';
import { afterSaleDays as lifecycleAfterSaleDays, afterSaleDeadline, afterSaleExpired, pickupRedeemed, isGroupOrder, autoReceiveDays, transitDays, returnWindowDays } from './order-lifecycle.mjs';
import { scheduleCloseWechatOrder } from './wechat-order-guard.mjs';
import { regionScope } from './regions.mjs';
import { ensureEntitlements, voidEntitlements } from './package-entitlements.mjs';
import { assertCanConsume } from './member-gate.mjs';

export const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
export const cents = value => { const n = Number(value); if (!Number.isFinite(n) || n < 0 || n > 100000000) fail('金额超出范围'); return Math.round(n * 100); };
const safeImage = value => !value || /^\/(assets|uploads)\/[a-zA-Z0-9_.\/-]+$/.test(value) && !value.split('/').some(part => part === '.' || part === '..');
export function validate(kind, input, schema = schemas[kind], context = {}) {
  if (!schema || !input || typeof input !== 'object' || Array.isArray(input)) fail('无效资料');
  const result = {};
  for (const field of schema.fields) {
    if (kind === 'products' && ['detailImages', 'mainImages'].includes(field.key)) continue;
    const raw = input[field.key] ?? field.default ?? (field.type === 'select' ? Object.keys(field.options)[0] : '');
    if (field.required && !String(raw).trim()) fail(field.label + '不能为空');
    if (field.type === 'number') {
      if (raw === '' && ['memberPrice', 'retailPrice', 'deduction'].includes(field.key)) { result[field.key] = ''; continue; }
      const n = Number(raw || 0);
      if (!Number.isFinite(n) || n < (field.min ?? 0) || n > (field.max ?? 100000000) || (field.integer && !Number.isInteger(n))) fail(field.label + '格式不正确');
      result[field.key] = n;
    } else {
      if (typeof raw !== 'string' && !(field.key === 'categories' && Array.isArray(raw))) fail(field.label + '格式不正确');
      const value = Array.isArray(raw) ? raw.join(',') : raw.trim();
      if (value.length > (field.type === 'textarea' ? 20000 : 1000)) fail(field.label + '过长');
      // 动态选项（optionsKind）的取值由业务模块维护，交由各自的业务校验把关，这里不做静态枚举比对。
      if (field.type === 'select' && !field.optionsKind && !Object.hasOwn(field.options, value)) fail(field.label + '选项不正确');
      if (field.type === 'image' && !safeImage(value)) fail('图片请使用本地图片空间上传的路径');
      if (field.type === 'datetime-local' && value && !Number.isFinite(Date.parse(value))) fail(field.label + '格式不正确');
      result[field.key] = value;
    }
  }
  if (kind === 'products') {
    // 专区迁移校验要看改动前的归属：同一个 editing context 里多处复用。
    const previous = context.store && context.id ? context.store.get('products', context.id) : null;
    // 特产地区：必须是真实存在的「特产地区」类目，否则小程序地区栏里查无此项。
    // 选填，留空表示不归属任何地区（「全部」标签下照样能看到它）。
    if (result.regionId && context.store) {
      const region = context.store.get('categories', result.regionId);
      if (!region || region.scope !== regionScope) fail('所属特产地区不存在，请先在「类目管理」新增「特产地区」再选择');
    }
    // 易货专区恒为 100% 抵扣券：现金比例只能是 0，避免后台表单残留值触发比例校验。
    if (result.placement === barterArea) { result.electronicPercent = 100; result.consumptionPercent = 0; result.boostPercentXfq = 0; result.boostPercentCny = 0; if (input.cashPercent !== undefined) input.cashPercent = 0; }
    // 特惠套餐 2026-11-30 起是「抵扣券 + 消费券 + 现金」三部分，现金由前两项自动补足，
    // 所以「抵扣券 + 现金 = 100」这条老校验对它不再成立，要跳过。
    // gift-2000/5000/10000 这类老「自营套餐」同时命中两个名单：历史语义是自营专区（券上限 50%），
    // 所以这里把 consumption 排除在特惠套餐之外，避免它们被按三币种放开到 100%。
    const productId = input.id ?? context.id;
    const specialNow = isSpecialPackageProduct({ ...result, id: productId }) && !isConsumptionProduct({ ...result, id: productId });
    if (!specialNow && input.cashPercent !== undefined && Number(input.cashPercent) !== 100 - result.electronicPercent) fail('抵扣券与现金比例须合计100%');
    // 与专区判定同源：后台选择了好物优选就自动纳入，不必再维护固定商品编号。
    const discover = isDiscoverProduct({ ...result, id: input.id ?? context.id });
    if (discover) {
      discoverElectronicPercent(result);
      result.rebateBps = normalizeRebateBps(input.rebateBps ?? result.rebateBps);
      if (input.walletPercent !== undefined && Number(input.walletPercent) !== 0) fail('好物优选不能使用余额付款');
    } else if (input.walletPercent !== undefined && Number(input.walletPercent) !== 100 - result.electronicPercent) fail('抵扣券与余额比例须合计100%');
    // 现金下限：自营专区新建/修改的抵扣券比例最多 50%（现金至少 50%）。
    // 只卡入口不改写存量：老商品已有的高券比例原样保留，已提交订单的冻结快照更不受影响。
    // 好物优选由 discoverElectronicPercent 兜同样的限；易货专区恒 100% 券，不套现金下限。
    // 特惠套餐 2026-11-30 起允许券合计 100%（0 现金），改由三币种校验统一把关。
    if (specialNow) {
      specialPackageRates(result);
      specialPackageBoostRates(result);
    } else if (!discover && result.placement !== barterArea && (result.placement === 'savings' || consumptionProductIds.includes(input.id ?? context.id))
      && Number.isInteger(result.electronicPercent) && result.electronicPercent > maxElectronicPercent) fail('自营专区、特惠套餐与好物优选的抵扣券比例最多 ' + maxElectronicPercent + '%，现金不得低于 ' + (100 - maxElectronicPercent) + '%');
    // 售价下限：默认进货价的 1.6 倍，防止低价倾销把毛利打穿。
    // 例外：供应链代发商品（挂了 supplierProducts 映射）的采购价与市场价都由供应商定死，
    // 我方既没有议价空间，也不能把售价顶到供应商指导价之上（会直接卖不动、还会被渠道投诉）。
    // 所以这类商品只守一条底线：**不得低于进货价**。历史上曾用 1.5 倍做下限，
    // 但货盘里约三成商品的市场价只有成本的 1.1–1.5 倍（例：41.59 进货 / 55.90 市场价），
    // 按 1.5 倍会被整批挡在门外。2026-12-04 用户拍板：按供应商市场价上架，成本线兜底。
    const supplierMapped = Boolean(
      context.supplierMapped
      || (context.store && (input.id ?? context.id) && context.store.get('supplierProducts', String(input.id ?? context.id)))
    );
    const floorRate = supplierMapped ? 1 : 1.6;
    if (supplierMapped) {
      if (result.memberPrice !== '' && cents(result.memberPrice) < cents(result.purchasePrice)) fail('代发商品的销售价不能低于进货价');
    } else if (result.memberPrice !== '' && cents(result.memberPrice) < Math.round(cents(result.purchasePrice) * floorRate)) fail('销售价必须不低于进货价的 ' + floorRate + ' 倍');
    result.categories = result.categories.split(',').map(x => x.trim()).filter(Boolean);
    if (result.placement === 'savings') {
      if (isSpecialPackageProduct(input.id) || discoverProductIds.includes(input.id)) fail('现有特惠套餐或优选商品请保留原专区，新商品请独立创建');
      if (previous && ['gifts', 'benefits'].includes(checkoutArea(previous))) fail('该商品已归属其他专区，请新建商品而不是修改专区', 409);
      result.categories = [...new Set([...result.categories.filter(id => !['benefits', 'gifts'].includes(id)), 'savings'])];
      // 2026-12-10 起自营专区与好物优选同口径：必须填让利比例（5%–35%），
      // 券抵扣比例恒等于它的一半。保存时就拦住越界值，别等会员下单才报 400。
      result.rebateBps = normalizeRebateBps(result.rebateBps, '自营专区');
    }
    if (result.placement === 'gifts') {
      if (consumptionProductIds.includes(input.id) || discoverProductIds.includes(input.id)) fail('现有自营专区或优选商品请保留原专区，新套餐请独立创建');
      if (previous && ['savings', 'benefits'].includes(checkoutArea(previous))) fail('该商品已归属其他专区，请新建套餐而不是修改专区', 409);
      result.categories = [...new Set([...result.categories.filter(id => !['savings', 'benefits'].includes(id)), 'gifts'])];
    }
    // 好物优选：categories 是下单时校验专区归属的依据，这里替商家补齐，
    // 否则会出现「后台已选好物优选、前台下单却报不属于所选专区」。
    if (discover) result.categories = [...new Set([...result.categories.filter(id => !['savings', 'gifts'].includes(id)), 'benefits'])];
    if (result.placement === barterArea) {
      if (previous && ['savings', 'gifts', 'benefits'].includes(checkoutArea(previous))) fail('该商品已归属其他专区，易货专区请新建商品', 409);
      // 易货专区：全额抵扣券、不参与好物优选让利、必须挂归属商户与商家报价。
      if (Number(input.rebateBps) > 0) fail('易货专区商品不参与好物优选让利');
      result.rebateBps = 0;
      result.categories = result.categories.filter(id => !['savings', 'gifts', 'benefits'].includes(id));
      // 岗位账号（supply/ops）没有「易货交易」模块权限，前端拿不到商户下拉列表，
      // 提交时 barterMerchantId 是空串，改个价格也会被这里挡下来。
      // 编辑已有易货商品时沿用原归属商户，只有新建（previous 为空）才强制选择。
      const merchantId = String(input.barterMerchantId ?? '').trim() || String(previous?.barterMerchantId || '').trim();
      if (!merchantId) fail('易货专区商品请选择归属易货商户');
      if (context.store) {
        const row = context.store.get(barterMerchantsKind, merchantId);
        if (!row) fail('归属易货商户不存在，请先在中台「易货交易」完成商家入驻');
        if (row.status !== 'active' && String(input.status || 'normal') === 'normal') fail('该易货商户当前不可经营（' + (barterMerchantStatusLabels[row.status] || row.status) + '），商品不能上架', 409);
      }
      result.barterMerchantId = merchantId;
      const proposed = Number(input.proposedPriceYuan);
      if (!Number.isFinite(proposed) || proposed <= 0) fail('易货专区商品请填写商家报价（元）');
      result.proposedPriceYuan = proposed;
      // 核价门禁：中台核价通过（barterApprovedAt）后才能出售中，否则一律留在待核价。
      const approved = Boolean(previous?.barterApprovedAt || input.barterApprovedAt);
      if (!approved) result.status = 'pending';
      else if (String(input.status || '') === 'hidden') result.status = 'hidden';
      else result.status = 'normal';
    }
    if (input.mainImages !== undefined) {
      if (!Array.isArray(input.mainImages) || input.mainImages.length > 3 || input.mainImages.some(url => typeof url !== 'string' || !url || !safeImage(url))) fail('商品主图最多3张，且须使用本地图片路径');
      result.mainImages = [...new Set(input.mainImages)];
      if (result.mainImages.length) result.image = result.mainImages[0];
    }
    result.imageHeight = Number(input.imageHeight) || 348;
    if (input.detailImages !== undefined) {
      if (!Array.isArray(input.detailImages) || input.detailImages.length > 40 || input.detailImages.some(url => typeof url !== 'string' || !url || !safeImage(url))) fail('商品详情图片路径不正确');
      result.detailImages = input.detailImages;
    }
    result.skus = Array.isArray(input.skus) ? input.skus.map((sku, i) => {
      const price = cents(sku.price);
      const stock = Number(sku.stock);
      // 规格价下限跟商品主体同一条口径：代发商品守成本线，自有商品守 1.6 倍。
      if (!Number.isInteger(stock) || stock < 0 || stock > 100000000 || !String(sku.name || '').trim() || price < Math.round(cents(result.purchasePrice) * floorRate)) fail('规格的名称、价格或库存不正确');
      if (sku.image && !safeImage(sku.image)) fail('规格图片路径不正确');
      // 规格主图轮播：选中该规格时顶部整组换成这一档的图，不再与其它型号混排。
      // 第一张同时写进 image，订单行/列表取图不用再判断一次。
      const mainImages = sku.mainImages === undefined ? undefined : (Array.isArray(sku.mainImages) ? [...new Set(sku.mainImages)] : []);
      if (mainImages && (mainImages.length > 5 || mainImages.some(url => typeof url !== 'string' || !url || !safeImage(url)))) fail('规格主图最多5张，且须使用本地图片路径');
      // 规格详情图：选中该规格时详情区整屏切换成这组图，不再与主商品详情混排
      const detailImages = sku.detailImages === undefined ? undefined : (Array.isArray(sku.detailImages) ? sku.detailImages : []);
      if (detailImages && (detailImages.length > 20 || detailImages.some(url => typeof url !== 'string' || !url || !safeImage(url)))) fail('规格详情图片路径不正确，每档最多20张');
      const cover = mainImages && mainImages.length ? mainImages[0] : sku.image;
      return { id: String(sku.id || 'sku-' + i).slice(0, 100), name: String(sku.name).slice(0, 100), price: (price / 100).toFixed(2), stock, sn: String(sku.sn || '').slice(0, 100), ...(cover ? { image: cover } : {}), ...(mainImages && mainImages.length ? { mainImages } : {}), ...(detailImages && detailImages.length ? { detailImages: [...new Set(detailImages)] } : {}) };
    }) : [];
    if (new Set(result.skus.map(s => s.id)).size !== result.skus.length) fail('规格 ID 不能重复');
    if (result.skus.length) result.stock = result.skus.reduce((n, s) => n + s.stock, 0);
  }
  if (result.startAt && result.endAt && Date.parse(result.endAt) <= Date.parse(result.startAt)) fail('结束时间须晚于开始时间');
  return result;
}
export function publicProduct(p) {
  const result = { ...p, retailPrice: p.retailPrice === '' ? '' : Number(p.retailPrice).toFixed(2), memberPrice: p.memberPrice === '' ? '' : Number(p.memberPrice).toFixed(2), deduction: p.deduction ? String(p.deduction) : '' };
  for (const key of ['purchasePrice', 'settlementPrice', 'deleted', 'version']) delete result[key];
  if (isSpecialPackageProduct(p)) {
    // 特惠套餐按「每款商品」自己的比例下发支付规则；未配置券比例的商品仍是 100% 现金。
    const rates = specialPackageRates(p);
    result.paymentRule = specialPackagePaymentRule(p);
    result.electronicPercent = rates.electronic;
    result.consumptionPercent = rates.consumption;
    result.boostPercentXfq = specialPackageBoostRates(p).xfq;
    result.boostPercentCny = specialPackageBoostRates(p).cny;
    // 券抵扣金额 = 抵扣券 + 消费券两段（取整分，现金为余数），前端直接展示，不再各自算一遍
    const voucherPercent = rates.electronic + rates.consumption;
    result.deduction = voucherPercent && p.memberPrice !== '' ? ((cents(p.memberPrice) - Math.round(cents(p.memberPrice) * (100 - voucherPercent) / 100)) / 100).toFixed(2) : '';
  }
  result.purchaseArea = checkoutArea(p);
  if (reportingProduct(p)) {
    // 倍率按板块取（2026-12-04）：自营专区 ×1 算力积分、不送抵扣券；
    // 特惠套餐维持 ×2 算力 + ×1 抵扣券。两个分项倍数单独给，前端按账户分别展示。
    const area = checkoutArea(p), rates = reportingRatesFor(area);
    const baseCents = p.memberPrice === '' ? 0 : cents(p.memberPrice);
    result.reportingPointsRule = {
      model: reportingModelFor(area), basis: 'product-subtotal',
      multiplier: rates.points + rates.voucher,
      pointsMultiplier: rates.points, voucherMultiplier: rates.voucher,
      points: p.memberPrice === '' ? '' : formatReportingPoints(baseCents * rates.points / 100),
      voucher: p.memberPrice === '' ? '' : formatAccount(baseCents * rates.voucher / 100)
    };
  }
  if (isConsumptionProduct(p)) {
    // 自营专区（2026-12-10 起）：与好物优选同一口径，券比例由「让利比例 ÷ 2」派生。
    const electronicPercent = savingsElectronicPercent(p);
    result.electronicPercent = electronicPercent;
    result.paymentRule = { model: savingsCashModel, electronicPercent, cashPercent: 100 - electronicPercent, walletPercent: 0, provider: 'wechat', available: false };
    result.rebateBps = normalizeRebateBps(p.rebateBps, '自营专区');
    result.rebateText = (result.rebateBps / 100).toFixed(0) + '%';
    const preview = price => {
      if (price === '' || price == null || cents(price) <= 0) return undefined;
      const policy = savingsPolicy(cents(price), electronicPercent);
      return { electronic: (policy.electronicUnits / 10000).toFixed(2), cash: (policy.cashCents / 100).toFixed(2) };
    };
    result.paymentPreview = preview(p.memberPrice);
    result.skus = (result.skus || []).map(sku => ({ ...sku, paymentPreview: preview(sku.price) }));
    result.deduction = result.paymentPreview?.electronic || '';
  }
  if (isDiscoverProduct(p)) {
    const electronicPercent = discoverElectronicPercent(p);
    result.electronicPercent = electronicPercent;
    result.paymentRule = { model: discoverCashModel, electronicPercent, cashPercent: 100 - electronicPercent, walletPercent: 0, provider: 'wechat', available: false };
    const preview = price => {
      if (price === '' || price == null || cents(price) <= 0) return undefined;
      const policy = discoverPolicy(cents(price), electronicPercent);
      return { electronic: (policy.electronicUnits / 10000).toFixed(2), cash: (policy.cashCents / 100).toFixed(2) };
    };
    result.paymentPreview = preview(p.memberPrice);
    result.skus = (result.skus || []).map(sku => ({ ...sku, paymentPreview: preview(sku.price) }));
    result.deduction = result.paymentPreview?.electronic || '';
    result.rebateBps = normalizeRebateBps(p.rebateBps);
    result.rebateText = (result.rebateBps / 100).toFixed(0) + '%';
  }
  if (isBarterProduct(p)) {
    // 易货专区：券标价即全额，现金恒为 0，不走在线支付。
    result.electronicPercent = 100;
    result.paymentRule = { model: consumptionCashModel, electronicPercent: 100, cashPercent: 0, walletPercent: 0, provider: 'voucher', available: true };
    result.deduction = p.memberPrice === '' ? '' : Number(p.memberPrice).toFixed(2);
    result.barterMerchantId = p.barterMerchantId || '';
    result.barterApproved = Boolean(p.barterApprovedAt);
    result.paymentPreview = p.memberPrice === '' ? undefined : { electronic: Number(p.memberPrice).toFixed(2), cash: '0.00' };
  }
  return result;
}
export function preserveProductImages(input, previous) {
  return { ...input, mainImages: input.mainImages ?? previous.mainImages, detailImages: input.detailImages ?? previous.detailImages, imageHeight: input.imageHeight ?? previous.imageHeight,
    // 规格图（主图 + 详情图）没提交时沿用旧值：总后台的商品规格表单只有主图字段，
    // 直接覆盖会把商家后台配好的规格详情图清空。
    skus: Array.isArray(input.skus) ? input.skus.map(s => { const old = previous.skus?.find(row => row.id === s.id); return { ...s, image: s.image === undefined ? old?.image : s.image, mainImages: s.mainImages === undefined ? old?.mainImages : s.mainImages, detailImages: s.detailImages === undefined ? old?.detailImages : s.detailImages }; }) : input.skus };
}
export function updateProductSaleSettings(store, id, input, actor) {
  return store.transaction(() => {
    const product = store.get('products', id);
    if (!product) fail('商品不存在或已移入回收站', 404);
    if (!Number.isInteger(input.version) || input.version !== product.version) fail('商品已更新，请刷新后重试', 409);
    const changes = {};
    // 易货专区：券比例恒为 100%、不参与让利、未核价不得上架。
    if (isBarterProduct(product)) {
      if (input.electronicPercent !== undefined) fail('易货专区恒为 100% 抵扣券，无需设置支付比例');
      if (input.rebateBps !== undefined) fail('易货专区商品不参与好物优选让利');
      if (input.status === 'normal' && !product.barterApprovedAt) fail('该易货商品尚未核价通过，请先在中台「易货交易」完成核价', 409);
    }
    if (input.status !== undefined) {
      if (!['normal', 'hidden'].includes(input.status)) fail('请选择上架或下架');
      changes.status = input.status;
    }
    if (input.electronicPercent !== undefined || input.consumptionPercent !== undefined
      || input.boostPercentXfq !== undefined || input.boostPercentCny !== undefined) {
      const consumption = isConsumptionProduct(product);
      // 特惠套餐 2026-11-30 起支持逐款设置三币种比例与直推两段比例。
      // 同上：老「自营套餐」两个名单都命中时按自营专区处理。
      const special = isSpecialPackageProduct(product) && !consumption;
      if (!consumption && !special && !isDiscoverProduct(product)) fail('此支付比例设置用于自营专区、特惠套餐或好物优选商品');
      if (special) {
        // 先合并出完整商品再校验：合计上限要看改动后的值，不能只看本次传入的那一项。
        const next = {
          ...product,
          ...(input.electronicPercent !== undefined ? { electronicPercent: input.electronicPercent } : {}),
          ...(input.consumptionPercent !== undefined ? { consumptionPercent: input.consumptionPercent } : {}),
          ...(input.boostPercentXfq !== undefined ? { boostPercentXfq: input.boostPercentXfq } : {}),
          ...(input.boostPercentCny !== undefined ? { boostPercentCny: input.boostPercentCny } : {})
        };
        specialPackageRates(next);
        specialPackageBoostRates(next);
        if (input.walletPercent !== undefined && input.walletPercent !== 0) fail('特惠套餐不能使用余额付款');
        for (const key of ['electronicPercent', 'consumptionPercent', 'boostPercentXfq', 'boostPercentCny']) {
          if (input[key] !== undefined) changes[key] = input[key];
        }
      } else {
        // 自营专区与好物优选同口径（2026-12-10）：券比例由「让利比例 ÷ 2」派生，一律不再手填。
        // 旧的「券最多 50%、现金至少 50%」硬约束随之失效 —— 券比例最高只有 17.5%。
        if (input.electronicPercent !== undefined) fail('抵扣券比例由让利比例自动推导，请改为设置让利比例');
        if (input.cashPercent !== undefined) fail('现金比例由让利比例自动推导，不可手改');
        if (input.walletPercent !== undefined && input.walletPercent !== 0) fail('该专区不能使用余额付款');
        if (input.rebateBps === undefined) fail('请设置让利比例（5%–35%），抵扣券比例自动为它的一半');
      }
    }
    // 让利比例：好物优选与自营专区共用（2026-12-10 起）。
    if (input.rebateBps !== undefined) {
      if (!isDiscoverProduct(product) && !isConsumptionProduct(product)) fail('让利比例仅用于好物优选与自营专区商品');
      changes.rebateBps = normalizeRebateBps(input.rebateBps, isConsumptionProduct(product) ? '自营专区' : '好物优选');
    }
    if (!Object.keys(changes).length) fail('请选择需要修改的上架状态、支付比例或让利比例');
    const saved = store.put('products', id, { ...product, ...changes }, product.version);
    store.audit(actor.subject, '调整商品上架状态或支付比例', id);
    return saved;
  });
}
function adjustStock(store, item, delta) {
  const product = store.get('products', item.productId, true);
  if (!product) fail('商品库存记录不存在', 409);
  if (item.skuId) {
    const sku = product.skus.find(s => s.id === item.skuId);
    if (!sku) fail('订单使用的规格不能删除', 409);
    if (sku.stock + delta < 0) fail('库存不足', 409);
    sku.stock += delta;
  }
  if (product.stock + delta < 0) fail('库存不足', 409);
  product.stock += delta;
  store.put('products', product.id, product);
}
export function createOrder(store, memberId, input) {
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 20) fail('请选择商品');
  let address = input.address;
  const classifiedItems = input.items.map(i => {
    const product = store.get('products', i.productId);
    // noPickup 在这里快照一次：建单后供应商映射/自提开关可能被改，
    // 核销台与订单视图只能读行数据，重查商品表会让历史单的资格跟着漂移。
    return { productId: i.productId, purchaseArea: checkoutArea(product), noPickup: pickupForbidden(store, i.productId) };
  });
  const hasNoPickup = classifiedItems.some(i => i.noPickup);
  const hasDiscover = classifiedItems.some(i => i.purchaseArea === 'benefits');
  const hasNewConsumption = input.items.some(i => store.get('products', i.productId)?.placement === 'savings');
  const hasNewSpecial = input.items.some(i => store.get('products', i.productId)?.placement === 'gifts');
  const hasBarter = input.items.some(i => store.get('products', i.productId)?.placement === barterArea);
  const selectedArea = input.purchaseArea || (!input.promotionGroupId && hasNewSpecial ? 'gifts' : '') || (!input.promotionGroupId && hasDiscover ? 'benefits' : !input.promotionGroupId && hasNewConsumption ? 'savings' : !input.promotionGroupId && hasBarter ? barterArea : '');
  if (!input.promotionGroupId && hasBarter && (selectedArea !== barterArea || input.items.some(i => store.get('products', i.productId)?.placement !== barterArea))) fail('易货专区商品请单独提交订单');
  if (!input.promotionGroupId && hasDiscover && (selectedArea !== 'benefits' || input.items.length !== 1 || !classifiedItems.every(i => i.purchaseArea === 'benefits'))) fail('好物优选商品请单独提交订单');
  // 好物优选不再一律配送：总仓/商家门店有现货的可以自提，只有供应链代发/运营标记「仅配送」的必须配送。
  // 判据见 fulfillment-rules（供应商映射 + 商品级自提开关），不是专区，也不是商品名单。
  // 任一商品被标记禁自提（供应链代发 / 运营勾「仅配送」）就明确提示，别落到下一句笼统的
  // 「当前商品不支持该自提流程」——后者分不清是专区不开放还是货不在手上。2026-12-07 之前
  // 只对好物优选生效，易货专区那 6 件 barter-cc-* 供应链货因此拿到的是含糊提示。
  if (!input.promotionGroupId && input.fulfillment === 'pickup' && hasNoPickup) fail('该商品仅支持配送，请把收货方式改为配送', 409);
  const consumption = !input.promotionGroupId && ['savings', 'benefits'].includes(selectedArea) && classifiedItems.every(i => i.purchaseArea === selectedArea);
  if (!input.promotionGroupId && hasNewConsumption && !consumption) fail('自营专区商品请单独提交订单');
  if (hasNewSpecial && (input.promotionGroupId || selectedArea !== 'gifts' || !classifiedItems.every(isSpecialPackageItem))) fail('特惠套餐请单独提交订单');
  // 拼团单也允许自提：中奖者凭核销码到总仓或任意门店拿货，未中奖则退本金，履约方式不影响结算。
  // 易货专区（2026-12-02 起）同样支持自提：pickupEligibleItems 认 purchaseArea='barter'，
  // 客户可自行选择快递或到店提货；易货免运费，两种方式金额一致，不存在补差价。
  // 好物优选（同日起）按行上的 noPickup 快照判定：本地现货可自提，供应链代发只能配送。
  const pickup = ((!input.promotionGroupId && pickupEligibleItems(classifiedItems)) || (Boolean(input.promotionGroupId) && promotionPickupItems(classifiedItems))) && input.fulfillment === 'pickup';
  if (input.fulfillment && !['pickup','delivery'].includes(input.fulfillment) || input.fulfillment === 'pickup' && !pickup) fail('当前商品不支持该自提流程');
  // 自提单不产生配送，但必须绑定具体门店和可核实的提货人电话；
  // 不再接受“总仓或任意门店”这种事后无法核对的占位地址。
  let pickupPoint = null;
  if (pickup) {
    // 普通商城单必须由前端选具体门店；拼团/易货的旧入口没有选择器，暂时回落到第一个启用点，
    // 保证老流程不被硬拦，后续入口补上选择器后再收紧。
    // 易货详情页（pages/barter-detail）直接 POST member/orders，既不带 purchaseArea 也不带 pickupPointId，
    // 只按前端参数判断会漏掉它 —— 用后端已算出的 hasBarter 一并兜底。否则 pointId 为空，
    // pickupSnapshot 直接 409「请选择已启用的总仓或门店自提点」（2026-12-08 线上复现，易货自提全部下不了单）。
    const legacyPickupEntry = Boolean(input.promotionGroupId) || input.purchaseArea === barterArea || hasBarter;
    const pointId = input.pickupPointId || (legacyPickupEntry ? pickupPoints(store)[0]?.id : '');
    pickupPoint = pickupSnapshot(store, pointId);
    const safe = v => typeof v === 'string' ? v.trim() : '';
    const rawName = safe(address?.name) || safe(input.pickupContact?.name);
    if (!rawName && !legacyPickupEntry) fail('请填写提货人姓名');
    const name = rawName || '会员';
    const phone = safe(address?.phone) || safe(input.pickupContact?.phone) || String(store.get('members', memberId)?.phone || '').trim();
    if (name.length > 50) fail('提货人姓名过长');
    // 老入口（易货详情页/拼团）没有手机号输入框：会员本身也没绑手机号时放行，到店凭核销码核对；
    // 但只要填了值就必须是合法号码，避免脏数据流进核销台。
    if ((!legacyPickupEntry || phone) && !/^1[3-9]\d{9}$/.test(phone)) fail('请填写有效的提货人手机号');
    address = { name, phone, address: pickupPoint.name + '（' + pickupPoint.address + '）' };
  }
  if (!address || ['name', 'phone', 'address'].some(k => typeof address[k] !== 'string' || address[k].length > 500) || !String(address.name).trim() || !String(address.address).trim() || (!String(address.phone).trim() && !pickup)) fail('请填写收货人、电话和地址');
  // 平台只对会员开放：没走邀请码注册的人可以浏览，但下单一律拦在这里。
  const member = assertCanConsume(store, memberId);
  if (input.requestId !== undefined && (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.requestId))) fail('订单提交标识不正确');
  return store.transaction(() => {
    if (typeof input.requestId === 'string' && input.requestId.length <= 100) {
      const previous = store.orders(memberId).find(order => order.requestId === input.requestId);
      if (previous) return previous;
    }
    const group = input.promotionGroupId && store.get('platformLotteryGroups', String(input.promotionGroupId));
    if (input.promotionGroupId) {
      const now = Date.now(), p = group?.drawPolicy;
      if (!group || !isPromotion(p) || group.source === 'synthetic' || group.status !== 'running' || group.join_num >= 10 || p.configurationMissing.length || now < Date.parse(p.startsAt) || now >= Math.min(Date.parse(p.endsAt), Date.parse(group.expiresAt)) || group.session && now < Date.parse(group.session.startsAt) || store.get('platformLotteries', group.activity_id)?.state !== 'normal' || member.tenantId !== store.get('platformShops', group.shop_id)?.tenantId) fail('促销拼团当前不可下单', 409);
      if (input.items.length !== 1 || input.items[0].productId !== group.goods_id || Number(input.items[0].quantity) !== 1 || input.purchaseArea) fail('拼团每单仅限本团商品一件', 409);
      if (store.orders().filter(o => o.promotionPayment?.groupId === group.id && o.state === 'group_pending').length >= 10) fail('本团付款名额已满', 409);
    }
    const keys = new Set();
    const items = input.items.map(item => {
      const product = store.get('products', String(item.productId));
      if (!product || product.status !== 'normal') fail('商品已下架', 409);
      if (pickup && pickupForbidden(store, product.id)) fail('该商品仅支持配送');
      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) fail('购买数量不正确');
      const sku = item.skuId ? product.skus.find(s => s.id === item.skuId) : null;
      if (product.skus.length && !sku) fail('请选择有效商品规格');
      if (keys.has(product.id + '/' + (sku?.id || ''))) fail('商品规格重复');
      keys.add(product.id + '/' + (sku?.id || ''));
      if (quantity > (sku?.stock ?? product.stock)) fail('商品库存不足', 409);
      const price = group ? group.promotionPriceCents / 100 : sku ? sku.price : product.memberPrice;
      if (price === '' || price === null || price === undefined) fail('商品价格尚未配置');
      const shopId = product.shopId || 'local-main';
      const shop = store.get('platformShops', shopId);
      if (!shop || shop.status !== 'normal') fail('商品所属店铺不可用', 409);
      // 成本快照：报表算毛利必须用「下单当时」的进货价，否则商品改价后历史报表会跟着漂移。
      // 老商品可能没填进货价，此时记 0，报表按「无成本数据」处理，而不是当成毛利 100%。
      const costYuan = Number(product.purchasePrice);
      const purchaseCents = Number.isFinite(costYuan) && costYuan > 0 && costYuan <= 100000000 ? cents(product.purchasePrice) : 0;
      const row = { productId: product.id, purchaseArea: checkoutArea(product), shopId, name: product.name, image: sku?.image || product.image, skuId: sku?.id || '', skuName: sku?.name || '', quantity, unitCents: cents(price), subtotalCents: cents(price) * quantity, purchaseCents, weight: product.weight || 1, freightId: product.freightId, ...(isBarterProduct(product) ? { barterMerchantId: product.barterMerchantId || '' } : {}), ...(pickupForbidden(store, product.id) ? { noPickup: true } : {}) };
      adjustStock(store, row, -quantity);
      return row;
    });
    if (new Set(items.map(i => i.shopId)).size !== 1) fail('不同店铺的商品请分别提交订单');
    const subtotal = items.reduce((n, i) => n + i.subtotalCents, 0);
    // 分区运费必须先知道寄到哪：省份从会员填的整串地址里拆（与快递下单解析同一套规则）。
    // 自提单不产生配送，置空省份，避免拿「总仓自提」这种占位串解析出乱七八糟的区。
    const shipProvince = pickup ? '' : parseRegion(address?.address || '').province;
    const fees = (pickup ? [] : [...new Set(items.map(i => i.freightId).filter(Boolean))]).map(id => {
      const template = store.get('freight', id);
      if (!template || template.status !== 'normal') fail('运费模板不可用，请联系商家', 409);
      const rows = items.filter(i => i.freightId === id);
      // 按件模板算件数，按重量 / 分区模板算总公斤数；口径分叉只在这里出现一次。
      const weightKg = rows.reduce((n, i) => n + i.quantity * (template.valuation === 'piece' ? 1 : (Number(i.weight) || 1)), 0);
      return freightFor(store, template, { province: shipProvince, weightKg, subtotalCents: subtotal }).cents;
    });
    const strategy = store.setting('config').freightStrategy;
    // 快递实际要付给极兔的是人民币，和订单里的券是两个币种，必须分开留痕，否则对账时没法核。
    const shippingCents = !fees.length ? 0 : strategy === 'sum' ? fees.reduce((n, f) => n + f, 0) : strategy === 'min' ? Math.min(...fees) : Math.max(...fees);
    // 易货单全程以券计价（1 券 = 1 分），运费是人民币，按 1 元 = 3 券折算后才能加进总额。
    const freight = selectedArea === barterArea ? barterFreightCents(shippingCents) : shippingCents;
    if (group && (freight || items[0].shopId !== group.shop_id)) fail('该拼团须由活动店铺提供免运费商品', 409);
    const purchaseArea = selectedArea;
    // 易货专区不挂 categories 标签，按商品的 placement 判定归属即可。
    if (purchaseArea && purchaseArea !== barterArea && (!['savings','gifts','benefits'].includes(purchaseArea) || items.some(i => !store.get('products', i.productId).categories.includes(purchaseArea)))) fail('商品不属于所选专区');
    if (purchaseArea === barterArea) {
      // 易货区不支持现金、不支持在线支付的任何现金补差，只能是纯抵扣券单。
      // 收银台实际使用 electronic-cash（现金恒为 0，等于纯券单）。此前写的 'voucher'
      // 不在支付方式枚举里，是「下单放行、付款拒绝」的死校验，已对齐为真实值。
      if (input.paymentMethod && input.paymentMethod !== 'electronic-cash') fail('易货专区仅支持抵扣券支付', 409);
      // 2026-12-04 起易货不再免运费：配送按极兔分区价收，运费换算成券计入总额，
      // 平台侧收到的这笔券全部留作快递成本，不进 90/5/5 分账（见 settleBarterOrder）。
      assertBarterPurchasable(store, memberId, input.items);
    }
    // 特惠套餐按「商品自己的比例」冻结支付策略：券比例为 0 仍是历史全额现金模型（存量商品零变化），
    // 否则走「抵扣券 + 消费券 + 现金」模型，券在付款到账后扣、现金由渠道实收。
    const specialItems = items.filter(isSpecialPackageItem);
    const specialRates = specialItems.length ? specialPackageRates(store.get('products', specialItems[0].productId)) : null;
    if (specialItems.length && group) fail('特惠套餐不能参与拼团', 409);
    // 一单可以买多款套餐（各自发各自的券），但支付比例与直推比例是**订单级**冻结的：
    // 两款比例不同还并在一单，就会按第一款的比例收第二款的钱——直接挡掉，让会员分开下单。
    if (specialItems.length > 1) {
      const signature = item => {
        const product = store.get('products', item.productId);
        const rates = specialPackageRates(product), boost = specialPackageBoostRates(product);
        return [rates.electronic, rates.consumption, boost.xfq, boost.cny].join('/');
      };
      const first = signature(specialItems[0]);
      if (specialItems.some(item => signature(item) !== first)) fail('这几款套餐的抵扣券比例或直推比例不同，请分别下单', 409);
    }
    const cashOnly = specialItems.length > 0 && specialRates.electronic === 0 && specialRates.consumption === 0;
    if (cashOnly && input.paymentMethod && input.paymentMethod !== 'cash') fail('该特惠套餐商品为100%现金支付，不能使用抵扣券或平台余额', 409);
    const paymentPolicy = specialItems.length ? specialPackagePolicy(subtotal + freight, specialRates) : consumption || purchaseArea === barterArea ? checkoutPolicy(subtotal + freight, store.get('products', items[0].productId)) : group && isCashPromotion(group.drawPolicy) ? promotionCashPolicy(subtotal + freight, group.drawPolicy) : undefined;
    // 直推两段比例（转消费券 / 转抵扣券）按下单时冻结：事后改商品不能改写已提交订单的奖励口径。
    const boostPolicy = specialItems.length ? specialPackageBoostRates(store.get('products', specialItems[0].productId)) : null;
    // 让利比例按下单时快照冻结，结算不得回查商家当前配置。
    const referralRebate = consumption ? rebateSnapshot(store.get('products', items[0].productId)) : undefined;
    // 推荐关系同步按下单时快照冻结：结算前改绑/补绑不得改写这笔订单的受益人。
    const referralFrozen = referralRebate ? referralSnapshot(store, memberId) : undefined;
    const reportingPointsPolicy = reportingPolicy(items, purchaseArea, group?.id);
    // 随机立减只作用于普通商城在线支付订单：拼团、易货、纯余额/纯券单不参与。
    // 种子固定用 memberId + requestId，结算报价和实际下单才会得到同一个金额。
    const requestSeed = typeof input.requestId === 'string' ? input.requestId.slice(0, 100) : '';
    const discountCashCents = Number(paymentPolicy?.cashCents || 0);
    const randomDiscountCents = randomDiscountEnabled() && !group && purchaseArea !== barterArea && !(Number(paymentPolicy?.walletUnits || 0) > 0) && requestSeed
      ? randomDiscountCentsFor(`${memberId}:${requestSeed}`, discountCashCents)
      : 0;
    const orderGrossCents = subtotal + freight;
    // 普通商城单对外只保留“实付”作为订单金额：原价和抵扣券仅作内部台账。
    // 拼团、易货、特惠套餐另有各自的冻结金额口径，不在这里改写。
    const orderAmountCents = !group && selectedArea !== barterArea && !specialItems.length && paymentPolicy
      ? Math.max(0, Number(paymentPolicy.cashCents || 0) - randomDiscountCents)
      : null;
    // 风控预警与限单：普通商城订单先做频率、未支付、每日单量和金额限制；
    // 同会员 10 分钟内再次提交同金额订单必须留痕，开启审核开关后支付前转人工审核。
    // 拼团、易货走各自资金链路，不套用普通商城的限单规则。
    const riskApplicable = !group && selectedArea !== barterArea;
    const memberOrders = store.orders(memberId);
    const reviewAmountCents = Number(orderAmountCents ?? orderGrossCents);
    if (riskApplicable) assertOrderRiskLimits(memberOrders, memberId, reviewAmountCents);
    const repeatWindowMs = 10 * 60 * 1000;
    const nowMs = Date.now();
    const sameAmountRecent = memberOrders.filter(o => o.state !== 'cancelled'
      && Math.abs(Number(o.orderAmountCents ?? o.totalCents) - reviewAmountCents) <= 100
      && nowMs - Date.parse(o.createdAt) < repeatWindowMs);
    const sameAmountReview = riskApplicable && orderRiskLimitsEnabled() && sameAmountReviewEnabled() && sameAmountRecent.length > 0;
    const riskFlags = [
      ...(sameAmountRecent.length ? ['same_amount_repeat'] : []),
      ...(sameAmountReview ? ['same_amount_review'] : []),
    ];
    const reviewRequired = reviewAmountCents >= manualReviewCents() || sameAmountReview;
    const reviewStatus = reviewRequired ? 'pending' : 'approved';
    const testOrder = items.some(i => /测试|test/i.test(String(i.name || '')));
    const order = store.saveOrder({ id: 'HBX' + Date.now() + Math.random().toString(36).slice(2, 6).toUpperCase(), promotionGroupId: group?.id || '', requestId: requestSeed, memberId, memberName: member.name, shopId: items[0].shopId, state: 'unpaid', totalCents: orderGrossCents, ...(orderAmountCents > 0 ? { orderAmountCents, grossCents: orderGrossCents } : {}), freightCents: freight, ...(randomDiscountCents ? { randomDiscountCents } : {}), ...(selectedArea === barterArea ? { shippingCostCents: shippingCents } : {}), items, purchaseArea, paymentPolicy, ...(boostPolicy ? { boostPolicy } : {}), ...(referralRebate ? { rebate: referralRebate } : {}), ...(referralFrozen ? { referral: referralFrozen } : {}), ...(consumption || pickupEligibleItems(items) || Boolean(group) ? { fulfillment: pickup ? 'pickup' : 'delivery', paymentTradeNo: store.id('TX-') } : {}), ...(pickup ? { pickupMode: 'specific-point-v1', pickup: pickupPoint } : {}), ...(reviewRequired || riskFlags.length ? { reviewRequired, reviewStatus, riskFlags } : {}), ...(testOrder ? { testOrder: true } : {}), address: { name: address.name.trim(), phone: address.phone.trim(), address: address.address.trim() }, note: String(input.note || '').slice(0, 1000), orderType: 'goods', carrier: '', trackingNo: '' });
    if (reportingPointsPolicy) { order.reportingPointsPolicy = reportingPointsPolicy; Object.assign(order, store.saveOrder(order)); }
    store.audit(memberId, '提交订单', order.id);
    return order;
  });
}
/**
 * 配送订单自签收起的售后/计酬等待期（天）。
 *
 * 为什么常量要放在 domain 而不是自动任务里：订单「完成」即触发好物优选推广奖励结算，
 * 所以「期满才能完成」是所有入口的硬规则，不能只在定时任务里判断——
 * 否则会员端或管理端一个 complete 就能绕过 7 天等待提前拿奖励。
 * 自提核销没有配送签收环节（核销即完成），不适用本等待期。
 */
/** 自营专区与好物优选允许的最大抵扣券比例（现金下限的另一面） */
export const maxElectronicPercent = 50;
/** 大额订单人工审核门槛（分），默认 500 元；可用环境变量覆盖。
 * 每次调用现读环境变量：写成模块级常量后，任何在它之后加载的配置（测试夹具、启动脚本）
 * 都改不动门槛，只能靠导入顺序碰运气。 */
export const manualReviewCents = () => Math.max(0, Number(process.env.FHBOSS_MANUAL_REVIEW_CENTS || 50000));
/** 订单风控限单：默认开启，FHBOSS_RISK_LIMITS=0 可整体关闭；白名单里的会员不受限制。 */
const riskInt = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
export const orderRiskLimitsEnabled = () => process.env.FHBOSS_RISK_LIMITS !== '0';
export const orderCooldownSeconds = () => riskInt('FHBOSS_ORDER_COOLDOWN_SECONDS', 60);
export const unpaidOrderLimit = () => riskInt('FHBOSS_UNPAID_ORDER_LIMIT', 2);
export const dailyOrderLimit = () => riskInt('FHBOSS_DAILY_ORDER_LIMIT', 10);
export const dailyAmountLimitCents = () => riskInt('FHBOSS_DAILY_AMOUNT_LIMIT_CENTS', 200000);
export const sameAmountReviewEnabled = () => process.env.FHBOSS_SAME_AMOUNT_REVIEW !== '0';
const riskWhitelist = () => new Set(String(process.env.FHBOSS_RISK_WHITELIST || '').split(/[,\s]+/).filter(Boolean));
const shanghaiDay = value => {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }) : '';
};
export function assertOrderRiskLimits(orders, memberId, amountCents) {
  if (!orderRiskLimitsEnabled() || riskWhitelist().has(memberId)) return;
  const active = orders.filter(order => order.state !== 'cancelled');
  const now = Date.now();
  const cooldown = orderCooldownSeconds();
  if (cooldown > 0 && active.length) {
    const latest = active.reduce((max, order) => {
      const time = Date.parse(order.createdAt);
      return Number.isFinite(time) ? Math.max(max, time) : max;
    }, 0);
    const wait = latest + cooldown * 1000 - now;
    if (wait > 0) fail(`下单过于频繁，请 ${Math.ceil(wait / 1000)} 秒后再试`, 429);
  }
  const unpaidLimit = unpaidOrderLimit();
  if (unpaidLimit > 0 && active.filter(order => order.state === 'unpaid').length >= unpaidLimit) {
    fail('您有未支付订单，请先支付或取消后再下单', 429);
  }
  const today = shanghaiDay(new Date(now).toISOString());
  const todayOrders = active.filter(order => shanghaiDay(order.createdAt) === today);
  const countLimit = dailyOrderLimit();
  if (countLimit > 0 && todayOrders.length >= countLimit) fail('今日下单次数已达上限，请明天再试', 429);
  const amountLimit = dailyAmountLimitCents();
  if (amountLimit > 0) {
    const used = todayOrders.reduce((sum, order) => sum + Number(order.orderAmountCents ?? order.totalCents ?? 0), 0);
    if (used + amountCents > amountLimit) fail('今日下单金额已达上限，请明天再试', 429);
  }
}
export const afterSaleDays = lifecycleAfterSaleDays.delivery;
export { autoReceiveDays };
/** 售后期满时刻；未签收或无法判定返回 0（口径统一由 order-lifecycle 负责） */
export function afterSaleEndsAt(order) {
  const deadline = afterSaleDeadline(order);
  return Number.isFinite(deadline) ? deadline : 0;
}
/**
 * 履约确认（自提核销 / 配送签收）当场结算的套餐权益。
 *
 * 2026-12-08 用户定：所有权益统一在履约确认时生效，付款只代表钱到账。
 * 这里做两件事，都幂等：
 *   ① 生成旅游券权益包（ensureEntitlements 内部再判一次履约确认）；
 *   ② 直推人的抵扣券按套餐价 40% 转成消费券。
 * 失败只留痕，不阻断「货已交付」这件事——巡检与会员读页都会补。
 */
function grantPackageBenefitsOnFulfillment(store, order, actor) {
  settlePackageCashConversionSafely(store, order, actor);
  ensureEntitlements(store, order, { actor });
}
export function orderAction(store, orderId, action, input, actor) {
  return store.transaction(() => {
    const order = store.order(orderId);
    if (!order) fail('订单不存在', 404);
    const previousState = order.state;
    // 谁能推进订单履约：平台管理员、带店铺归属的商家管理员、以及被授予「订单」模块写权限的岗位账号。
    // 后两类由 server.mjs 的 /api/admin 通道在过了模块权限与店铺归属校验后打 ordersOperator 标记，
    // 领域层只认这个显式标记——不能靠「角色名看着像员工」来放行，否则绕过路由直接调库就没人管了。
    // 2026-12-11 修：此前这里只认 role==='admin'，supply/warehouse/ops 与商家账号点「发货」
    // 一律 404「订单不存在」（ship 分支还要求 admin，会退化成 409），履约完全走不通。
    const ordersOperator = actor?.ordersOperator === true;
    if (actor.role !== 'admin' && !ordersOperator && order.memberId !== actor.subject) fail('订单不存在', 404);
    const admin = actor.role === 'admin' || ordersOperator;
    // 在线支付回调是真实收款渠道，不是"本地记账"。__paySource 由服务端在验签解密后写入，
    // 管理端路由会剥离 __ 前缀字段，外部无法伪造。
    const wechatSettled = input?.__paySource === 'wechat-pay';
    // 线下大额转账通道（2026-12-07）：仅对套餐全额现金单、且开关打开 + 带转账流水号时成立。
    // 其余单一律走原口径：后台确认收款仍要求 allowLocalPaymentRecording，套餐仍只认渠道实收。
    const offlineTransfer = action === 'confirm-payment' && !wechatSettled && offlineTransferAllowed(store, order, input?.transferProof);
    if (action === 'confirm-payment' && admin && !wechatSettled && store.allowLocalPaymentRecording !== true && !offlineTransfer) fail('当前运行模式已关闭本地确认收款，请通过真实支付渠道收款', 403);
    if(order.source==='synthetic')fail('历史结构样本不可执行订单业务',409);
    if ((order.promotionPayment || order.promotionGroupId) && action === 'confirm-payment') fail('促销订单须在小程序按40/60账户支付，不能登记普通收款', 409);
    // 2026-11-26：特惠套餐的全额现金单也纳入这条硬闸——现金只能由支付渠道收取，
    // 后台「确认本地收款」对套餐一律不再可用（本地联调同样拦，避免两套口径）。
    // 2026-12-07 例外：线下大额转账开关打开且带凭证时放行，钱到的是公司账户，账上留 transferProof。
    if (action === 'confirm-payment' && !wechatSettled && order.paymentPolicy?.model === specialPackageCashModel && !offlineTransfer) fail('特惠套餐的现金须通过在线支付收取，不能登记普通收款', 409);
    if ([consumptionModel, consumptionCashModel, discoverModel, discoverCashModel, savingsCashModel].includes(order.paymentPolicy?.model) && action === 'confirm-payment' && !wechatSettled) fail([discoverModel, discoverCashModel].includes(order.paymentPolicy.model) ? '好物优选订单须按已冻结商品比例支付，不能登记普通收款' : order.paymentPolicy.model === consumptionModel ? '历史自营专区订单须按50/50账户支付，不能登记普通收款' : order.paymentPolicy.model === savingsCashModel ? '自营专区订单须按已冻结商品比例支付，不能登记普通收款' : '自营专区订单须按已冻结抵扣券/现金比例支付，不能登记普通收款', 409);
    if(input.updatedAt && input.updatedAt!==order.updatedAt)fail('订单已更新，请刷新后重试',409);
    if (action === 'update-address' && isPickupOrder(order)) fail('自提订单凭码在总仓或任意门店提货，无需修改收货地址', 409);
    if (action === 'update-address' && admin && ['unpaid','shipping'].includes(order.state)) {
      if(!input.address||['name','phone','address'].some(k=>typeof input.address[k]!=='string'||!input.address[k].trim()||input.address[k].length>500))fail('请完整填写收货信息');
      order.address=Object.fromEntries(['name','phone','address'].map(k=>[k,input.address[k].trim()]));
    } else if (action === 'update-note' && admin) {
      order.note=String(input.note||'').slice(0,1000);
    } else if (action === 'review' && actor.role === 'admin' && order.reviewStatus === 'pending') {
      // 大额人工审核：通过才放行支付；驳回直接取消并释放库存与冻结券。
      // 这一条不跟着 ordersOperator 放开：放行的是真金白银的收款闸门，只能平台管理员点。
      if (input?.approve === false) {
        order.reviewStatus = 'rejected'; order.state = 'cancelled';
        for (const item of order.items) adjustStock(store, item, item.quantity);
        releaseVouchers(store, orderId);
        scheduleCloseWechatOrder(store, order, actor);
      } else {
        order.reviewStatus = 'approved';
      }
      order.reviewedAt = new Date().toISOString(); order.reviewedBy = actor.subject || 'admin';
    } else if (action === 'update-shipping' && admin && order.state === 'receiving') {
      if(!String(input.carrier||'').trim()||!String(input.trackingNo||'').trim())fail('请填写物流信息');order.carrier=String(input.carrier).slice(0,100);order.trackingNo=String(input.trackingNo).slice(0,100);
    } else if (action === 'cancel' && order.state === 'unpaid') {
      order.state = 'cancelled'; for (const item of order.items) adjustStock(store, item, item.quantity);
      // 未支付订单取消后必须放掉冻结的券，否则会员余额被一张废单长期占用
      releaseVouchers(store, orderId);
      // 预支付单还在有效期内的话，会员回到收银台仍能付款成功。
      // 这里同步去微信关单（尽力而为，失败不影响取消结果）；真发生了迟到收款由 pay-http 自动原路退回。
      scheduleCloseWechatOrder(store, order, actor);
    } else if (action === 'confirm-payment' && admin && order.state === 'unpaid') {
      // 在线支付回调会带 __paySource 标记：此时钱已真实到账，不能再写「本地记账」流水，
      // 否则同一笔订单会出现「未发生第三方资金交易」与「渠道实收」两条互斥的账。
      const wechatPaid = input.__paySource === 'wechat-pay';
      if (order.items.some(isSpecialPackageItem)) {
        if (order.paymentPolicy?.model === specialPackageMixedModel) {
          // 按比例的特惠套餐单与自营同构：凭证由支付回调（或收银台）写入且已扣券，
          // 这里再记一笔 cashPayment 会造成「同一笔钱两条互斥凭证」，只做状态推进。
          if (!wechatPaid && !order.consumptionPayment) fail('该套餐为抵扣券+现金混合支付，请通过支付渠道或收银台完成付款', 409);
        } else {
          const expected = specialPackageCashPolicy(order.totalCents);
          if (Object.entries(expected).some(([key, value]) => order.paymentPolicy?.[key] !== value)) fail('套餐现金支付规则缺失或金额不一致，请核对历史订单', 409);
          // 全额现金套餐只认渠道实收；唯一例外是线下大额转账通道（开关 + 凭证双确认）。
          if (!wechatPaid) {
            if (!offlineTransfer) fail('特惠套餐的现金须通过在线支付收取，不能登记本地收款', 409);
            const proof = String(input.transferProof).trim().slice(0, 120);
            const recordedAt = new Date().toISOString();
            // 来源单列 offline-transfer：钱真到公司账户，报表要计现金，不能与「本地联调记账」混为一类。
            order.cashPayment = { ...expected, source: 'offline-transfer', status: 'recorded', method: 'cash', recordedAt, transferProof: proof, recordedBy: actor.subject || 'admin' };
            // 单独留一份通道凭据，退款与对账都按它认，不去猜 cashPayment 里的自由字段。
            order.offlineTransfer = { proof, recordedBy: actor.subject || 'admin', recordedAt };
            store.audit(actor.subject || 'admin', '特惠套餐线下转账收款 ' + (order.totalCents / 100).toFixed(2) + ' 元，转账凭证 ' + proof, orderId);
          } else {
            order.cashPayment = { ...expected, source: 'wechat-pay', status: 'recorded', recordedAt: new Date().toISOString() };
          }
        }
      } else if (wechatPaid && Number(order.paymentPolicy?.cashCents) === order.totalCents) {
        // 微信全额实收：补齐现金收款凭据，作为积分发放的有效付款凭证。
        order.cashPayment = { source: 'wechat-pay', status: 'recorded', method: 'wechat', cashCents: order.totalCents, electronicCents: 0, walletCents: 0, pointsCents: 0, recordedAt: new Date().toISOString() };
      }
      order.state = 'shipping'; order.paymentAt = new Date().toISOString();
      ensurePickupCode(store, order);
      // 旅游券权益包不在付款时生成：2026-12-08 起统一改为履约确认（核销 / 签收）后发放，
      // 见 pickup.mjs 的 redeemPickupOrder 与本文件的 receive 分支。
      // 付款成功不再发积分与抵扣券：2026-11-24 起改为「付款成功并核销后」发放，
      // 自提核销（pickup.mjs）与配送签收（下面的 receive 分支）两个履约节点各自触发。
      // 只有「不涉商城现金策略」的历史普通单还保留本地联调记账；特惠套餐已在上面拦截。
      // 线下转账是真钱进了公司账户，必须与「本地联调记账」分开记：前者有转账凭证、要参与对账。
      if (!wechatPaid) store.put('ledger', store.id('ledger-'), offlineTransfer
        ? { name: '线下转账收款', orderId, amount: order.total, type: 'goods', paymentSource: 'offline-transfer', transferProof: order.offlineTransfer?.proof || '', note: '客户线下转账，未经过第三方支付渠道；凭证 ' + (order.offlineTransfer?.proof || '') }
        : { name: '本地确认收款', orderId, amount: order.total, type: 'goods', note: '本地联调记账；未发生第三方资金交易' });
    } else if (action === 'pickup' && isPickupOrder(order)) {
      fail('请通过商城自提整单核销入口确认提货', 409);
    } else if (action === 'pickup' && admin && order.state === 'shipping' && order.fulfillment === 'pickup' && order.consumptionPayment && !pickupEligibleItems(order.items)) {
      order.state = 'completed'; order.receivedAt = new Date().toISOString(); order.firstReceivedAt = order.firstReceivedAt || order.receivedAt; order.completedAt = order.receivedAt;
      Object.assign(order, queueShippingUpload(order));
      grantReportingPointsSafely(store, order, actor);
      // 后台直接确认提货 = 履约确认：旅游券与直推转券在这一刻触发
      grantPackageBenefitsOnFulfillment(store, order, actor);
    } else if (action === 'ship' && admin && order.state === 'shipping' && order.fulfillment !== 'pickup') {
      if (!String(input.carrier || '').trim() || !String(input.trackingNo || '').trim()) fail('请填写快递公司和运单号');
      order.state = 'receiving'; order.carrier = String(input.carrier).slice(0, 100); order.trackingNo = String(input.trackingNo).slice(0, 100); order.shippedAt = new Date().toISOString();
      // 发货即定账：结算快照在这里一次算清并落进订单。之后补打结算单只读这份快照，
      // 商品改结算价、门店改费率都不会让已经发出去的单子变数。
      order.deliverySettlement = buildDeliverySettlement(store, order, { at: order.shippedAt });
      Object.assign(order, queueShippingUpload(order));
    } else if (action === 'receive' && order.state === 'receiving') {
      // __now 由服务端内部（超时自动签收）注入，外部请求带不进来（路由已剥离 __ 前缀）。
      const receivedAt = Number.isFinite(Number(input?.__now)) ? new Date(Number(input.__now)).toISOString() : new Date().toISOString();
      order.state = 'commenting'; order.receivedAt = receivedAt; order.firstReceivedAt = order.firstReceivedAt || receivedAt;
      // 自动签收与会员本人签收分开记：会员事后说「我没点过确认收货」时，后台要能分辨。
      if (input?.__auto) order.receiveSource = 'auto';
      // 配送单的履约确认点就是签收：货到会员手里才发积分与抵扣券（付款成功不提前发）。
      grantReportingPointsSafely(store, order, actor);
      // 签收同时触发套餐权益：旅游券权益包 + 直推人抵扣券转消费券（2026-12-08 起不再看付款）。
      grantPackageBenefitsOnFulfillment(store, order, actor);
    } else if (action === 'complete' && order.state === 'commenting') {
      // 完成即结算推广奖励：配送订单必须等签收满 7 天，任何入口都不能提前完成计酬。
      // 自提核销即完成（pickup 分支），不走这里，也不受等待期约束。
      // 有待处理的售后时不能完成：完成即结算推广奖励，钱还没定论就把奖励发出去只能事后追回。
      if (store.all('refunds').some(r => r.orderId === orderId && ['pending', 'refunding'].includes(r.status))) fail('该订单有待处理的售后，请先处理完成后再完成订单', 409);
      if (order.fulfillment !== 'pickup') {
        const endsAt = afterSaleEndsAt(order);
        if (!endsAt) fail('订单尚未发货，不能完成', 409);
        // __now 由服务端内部（自动任务）注入，外部请求带不进来（路由已剥离 __ 前缀）
        const nowMs = Number.isFinite(Number(input?.__now)) ? Number(input.__now) : Date.now();
        if (endsAt > nowMs) fail('配送订单须确认收货后才能完成；未确认的会在发货满 ' + autoReceiveDays + ' 天（运输 ' + transitDays + ' 天 + 退货期 ' + returnWindowDays + ' 天）时自动确认并计酬', 409);
      }
      order.state = 'completed'; order.completedAt = new Date().toISOString();
    } else if (action === 'refund' && ['shipping', 'receiving', 'commenting', 'completed'].includes(order.state)) {
      const receivedAt = order.firstReceivedAt || order.receivedAt, type = input.afterSaleType || 'refund';
      if (isActivePromotion(order.promotionPayment) && order.promotionWon && type === 'refund') fail('中奖商品不能申请退回', 409);
      if (!['refund', 'exchange'].includes(type)) fail('请选择退货退款或换货');
      // 售后期截止口径统一：拼团沿用原有的支付与奖励合同，其余订单一律按 order-lifecycle 判定。
      // 配送单的退货期从「视为快递签收」起算，确认收货（手动或满期自动）即终结退货权；
      // 关掉的是**会员自助的无理由入口**，质量问题、错发货这类履约异议仍由后台走客服处理。
      if (order.promotionPayment && receivedAt && Date.now() > Date.parse(receivedAt) + 7 * 86400000) fail('已超过签收后7天无理由退换期，请通过客服处理其他售后', 409);
      if (!isGroupOrder(order) && !admin) {
        if (pickupRedeemed(order)) fail('自提订单已核销提货，无理由退款入口已关闭；如有质量问题请联系客服处理', 409);
        if (receivedAt) fail('订单已确认收货，无理由退货入口已关闭；如有质量问题请联系客服处理', 409);
        if (afterSaleExpired(order)) fail('已超过发货后 ' + autoReceiveDays + ' 天退货期（运输 ' + transitDays + ' 天 + 退货期 ' + returnWindowDays + ' 天），请通过客服处理其他售后', 409);
      }
      if (type === 'exchange' && (!order.promotionWon || !receivedAt)) fail('拼团商品签收后可申请换货', 409);
      if (store.all('refunds').some(r => r.orderId === orderId && ['pending', 'refunding'].includes(r.status))) fail('该订单已有处理中的售后，请等待商家处理完成');
      if (!String(input.reason || '').trim()) fail('请填写售后原因');
      // 申请时先按整单快照落一份明细，运营可以在同意时改成「只退其中几件」。
      // 金额以服务端计算为准：refundCents 是本次可退现金额，前端不能手填。
      const appliedItems = type === 'exchange' ? [] : order.items.map(item => ({ productId: item.productId, skuId: item.skuId || '', name: item.name, skuName: item.skuName || '', quantity: item.quantity, unitCents: item.unitCents, subtotalCents: item.subtotalCents }));
      const remainingCents = Math.max(0, Number(order.totalCents || 0) - Number(order.refundedCents || 0));
      store.put('refunds', store.id('refund-'), { name: order.id, orderId, memberId: order.memberId, type, amount: type === 'exchange' ? '0.00' : (remainingCents / 100).toFixed(2), refundCents: type === 'exchange' ? 0 : remainingCents, scope: 'full', items: appliedItems, reason: String(input.reason).slice(0, 1000), status: 'pending' });
    } else fail('当前订单状态不能执行此操作', 409);
    // 订单完成即结算好物优选推广奖励；自提核销、确认收货、满期自动确认三条路径都在这里收口。
    if (order.state === 'completed' && previousState !== 'completed') { settleReferralRewards(store, order, actor); settleBarterOrder(store, order, actor); createOrderSettlement(store, order, actor); }
    store.audit(actor.subject, '订单操作：' + action, orderId);
    if(admin && input.reason)store.audit(actor.subject,'订单管理原因',JSON.stringify({id:orderId,action,reason:String(input.reason).slice(0,1000)}));
    return store.saveOrder(order);
  });
}
const refundItemKey = item => String(item?.productId || '') + '/' + String(item?.skuId || '');

/** 订单每行还剩多少可退：部分退款会按行占用数量，重复退同一件必须被拦住 */
export function refundableQuantities(order) {
  const used = order?.refundedItems || {};
  return (order?.items || []).map(item => {
    const key = refundItemKey(item);
    const refunded = Number(used[key] || 0);
    return { ...item, key, refunded, refundable: Math.max(0, Number(item.quantity || 0) - refunded) };
  });
}

/**
 * 哪些订单允许部分退款。
 * 账户抵扣、拼团、特惠套餐的金额不是「单价×件数」的简单加总，
 * 按明细退会分不干净，统一走整单退或线下协商。
 */
export function partialRefundable(order) {
  if (!order || Number(order.totalCents || 0) <= 0) return false;
  if (order.consumptionPayment || order.promotionPayment) return false;
  return !(order.items || []).some(isSpecialPackageItem);
}

/**
 * 解析本次退款范围。
 * 不传 input.items = 整单退（退剩余全额，含运费）；传了 = 按件退，金额由服务端算。
 * 选择的数量刚好覆盖全部剩余商品时会自动升级为整单退，避免漏退运费。
 */
export function resolveRefundScope(order, record, input = {}) {
  if (record?.type === 'exchange') fail('换货单不涉及退款金额', 409);
  const rows = refundableQuantities(order);
  const remainingCents = Math.max(0, Number(order.totalCents || 0) - Number(order.refundedCents || 0));
  if (!rows.length || rows.every(row => row.refundable <= 0)) fail('该订单商品已全部退款，没有可退数量', 409);
  // 明确失败退回待处理后再次点「同意退款」时不带明细：沿用上次冻结的部分退款范围，
  // 避免运营重复操作时静默变成整单退。传 scope:'full' 可显式改回整单。
  const forceFull = input?.scope === 'full';
  const requested = forceFull ? null
    : Array.isArray(input?.items) && input.items.length ? input.items
      : record?.scope === 'partial' && Array.isArray(record.items) && record.items.length ? record.items.map(item => ({ productId: item.productId, skuId: item.skuId, quantity: item.quantity }))
        : null;
  const pick = new Map(rows.map(row => [row.key, 0]));
  if (requested) {
    if (requested.length > rows.length) fail('退款商品数量超出订单明细', 409);
    for (const want of requested) {
      const key = refundItemKey(want);
      const row = rows.find(item => item.key === key);
      if (!row) fail('退款商品不在该订单内', 409);
      const quantity = Number(want.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) fail('退款数量须为正整数', 409);
      if (quantity > row.refundable) fail('该商品最多还能退 ' + row.refundable + ' 件', 409);
      pick.set(key, quantity);
    }
  } else for (const row of rows) pick.set(row.key, row.refundable);
  const items = rows.filter(row => pick.get(row.key) > 0).map(row => ({ productId: row.productId, skuId: row.skuId || '', name: row.name, skuName: row.skuName || '', quantity: pick.get(row.key), unitCents: row.unitCents, subtotalCents: Number(row.unitCents) * pick.get(row.key) }));
  if (!items.length) fail('请选择要退款的商品', 409);
  // 数量盖满全部剩余商品：按整单退处理，把运费一起退掉
  if (rows.every(row => pick.get(row.key) === row.refundable)) return { scope: 'full', items, refundCents: remainingCents };
  if (!partialRefundable(order)) fail('该订单类型不支持部分退款，请整单退或线下协商处理', 409);
  const refundCents = items.reduce((sum, item) => sum + item.subtotalCents, 0);
  if (refundCents <= 0) fail('退款金额必须大于 0', 409);
  if (refundCents >= remainingCents) fail('部分退款金额须小于剩余可退金额；整单退请直接点「同意退款」', 409);
  return { scope: 'partial', items, refundCents };
}

/**
 * 订单是否为渠道实收。
 * 这类订单退款必须走原路退回：只写本地流水会让「订单已退款」
 * 和「钱还在商户账上」长期对不上，且无法向用户交代。
 */
export function wechatRefundable(order) {
  const pay = order?.wechatPayment;
  const viaWechat = pay?.source === 'wechat-pay' || order?.wechatPayState === 'paid';
  return Boolean(viaWechat) && Number(pay?.amountCents ?? order?.totalCents ?? 0) > 0;
}

/**
 * 该订单通过微信**还能退**的现金。
 * 微信只经手现金，券抵扣部分与它无关，所以这里不能用订单总额去比对。
 */
export function wechatPendingCents(order) {
  const paidCents = Number(order?.wechatPayment?.amountCents ?? 0);
  if (!paidCents) return 0;
  const already = Number(order?.wechatRefundedCents || 0)
    || (order.wechatRefunds || []).reduce((sum, item) => sum + Number(item.cashCents ?? item.amountCents ?? 0), 0);
  return Math.max(0, paidCents - already);
}

/**
 * 微信商户退款单号：由售后记录 id 派生，固定不变。
 * 重试必须复用同一单号，微信据此保证不重复退款。
 */
export function wechatOutRefundNo(record) {
  const base = String(record?.outRefundNo || '').trim();
  if (base) return base;
  const stem = String(record?.id || '').replace(/^refund-/, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 62);
  return 'RF' + (stem || Date.now().toString(36).toUpperCase());
}

/**
 * 本地退款落账：回补库存、退还账户、冲回积分与推广奖励、置订单已退款、记流水。
 * 必须在事务内调用，且只调用一次（以售后记录状态作为幂等闸门）。
 * options.wechat 有值时表示资金已由原路退回，流水按真实资金流记，
 * 不再出现「仅本地记账；未调用支付退款」这种会误导运营的备注。
 */
export function applyRefundSettlement(store, record, order, actor, options = {}) {
  const wechat = options.wechat || null;
  const partial = record.scope === 'partial';
  const totalCents = Number(order.totalCents || 0);
  const alreadyCents = Number(order.refundedCents || 0);
  const refundCents = partial ? Number(record.refundCents || 0) : Math.max(0, totalCents - alreadyCents);
  const cumulative = Math.min(totalCents, alreadyCents + refundCents);
  // 部分退款不等于订单完结：钱退了一部分，剩下的商品还要继续履约
  const fullyRefunded = !partial || cumulative >= totalCents;
  const previousState = order.state;
  // 未发货订单退多少件就回补多少库存；已发货的退货，货还在买家手上，不回补
  if (order.state === 'shipping') for (const item of (partial ? record.items || [] : order.items)) adjustStock(store, item, Number(item.quantity || 0));
  if (fullyRefunded && order.promotionPayment) refundPromotionPrincipal(store, order, actor);
  if (fullyRefunded && order.consumptionPayment) refundConsumptionPayment(store, order, actor);
  // 套餐整单现金成交时把直推的抵扣券转成了消费券，退款要按比例撤销这次转换（没有记录时是空操作）
  reversePackageCashConversion(store, order, actor, { ratio: totalCents > 0 ? cumulative / totalCents : 1 });
  // 整单退款：套餐旅游券一并作废。礼盒还在仓库里，券却还能去住酒店，就是白送。
  // 已核销的部分不退（会员已享受服务），未核销的置为作废并记入报表的已作废量。
  if (fullyRefunded) voidEntitlements(store, order.id, actor, '订单整单退款');
  // 赠送权益按「累计已退金额 / 订单金额」的比例分次冲回（积分与抵扣券两个账户各自按比例）；推广奖励只在整单退完时冲回
  const reward = order.reportingPointsReward;
  reverseReportingPoints(store, order, actor, reward && totalCents > 0 ? { ratio: cumulative / totalCents } : {});
  if (fullyRefunded) reverseReferralRewards(store, order.id, actor);

  order.refundedCents = cumulative;
  if (partial) {
    const merged = { ...(order.refundedItems || {}) };
    for (const item of record.items || []) merged[refundItemKey(item)] = Number(merged[refundItemKey(item)] || 0) + Number(item.quantity || 0);
    order.refundedItems = merged;
    order.partialRefunds = [...(order.partialRefunds || []), { refundId: record.id, refundCents, items: record.items || [], refundedAt: new Date().toISOString(), refundMode: wechat ? 'wechat' : 'local', outRefundNo: record.outRefundNo || '' }];
  }
  if (fullyRefunded) order.state = 'refunded';
  if (wechat) {
    // 微信只退现金；券部分由 refundConsumptionPayment 回补账户。
    // 两个口径必须分开记，否则混合支付的「已退」会按订单总额虚高，重复退款校验就失灵了。
    const cashCents = Number(wechat.cashCents ?? wechat.refundCents ?? record.wechatRefundCents ?? refundCents);
    const entry = {
      refundId: wechat.refundId || '',
      outRefundNo: wechat.outRefundNo || record.outRefundNo || '',
      amountCents: cashCents,
      cashCents,
      orderCents: refundCents,
      refundedAt: wechat.successTime || new Date().toISOString(),
      status: 'SUCCESS',
      source: 'wechat-pay'
    };
    order.wechatRefunds = [...(order.wechatRefunds || []), entry];
    order.wechatRefundedCents = Number(order.wechatRefundedCents || 0) + cashCents;
    order.wechatRefund = { ...entry, cumulativeCents: cumulative };
  }
  store.saveOrder(order);
  // 易货订单退款回冲：消费者券已由上面的 refundConsumptionPayment 退回，
  // 这里处理商家 95% / 招商人 5% / 保证金消耗三者的还原。
  // 首版只收整单退：部分退款要按行分摊、还牵涉多次抵扣的追缴顺序，错账代价太高，留痕给人工。
  if (isBarterOrder(order)) {
    if (fullyRefunded) reverseBarterRewards(store, order.id, actor);
    else store.audit(actor.subject, '易货订单发生部分退款，尚未回冲商家/招商分成，需人工按比例处理：' + order.id, order.id);
  }
  const itemText = partial ? '，退货 ' + (record.items || []).map(item => item.name + '×' + item.quantity).join('、') : '';
  const note = wechat
    ? `已通过原路退回 ${(Number(order.wechatRefund?.cashCents ?? refundCents) / 100).toFixed(2)} 元${Number(order.wechatRefund?.orderCents ?? refundCents) !== Number(order.wechatRefund?.cashCents ?? refundCents) ? `（订单金额 ${(refundCents / 100).toFixed(2)} 元，券抵扣部分已回补会员账户）` : ''}${partial ? `；部分退款，累计 ${(cumulative / 100).toFixed(2)} / ${(totalCents / 100).toFixed(2)} 元${itemText}` : ''}，商户退款单号 ${wechat.outRefundNo || record.outRefundNo}${wechat.refundId ? '（原路退款单 ' + wechat.refundId + '）' : ''}`
    : order.consumptionPayment
      ? '已回原抵扣券和余额账户；未调用第三方支付退款'
      : `仅本地记账；未调用支付退款${partial ? '（部分退款 ' + (refundCents / 100).toFixed(2) + ' 元）' : ''}`;
  store.put('ledger', store.id('ledger-'), {
    name: order.consumptionPayment ? areaLabel(order.purchaseArea || (order.paymentPolicy.model === discoverModel ? 'benefits' : 'savings')) + '原账户退款' : wechat ? '在线支付退款' : '本地退款记录',
    orderId: order.id,
    amount: '-' + (refundCents / 100).toFixed(2),
    type: 'refund',
    note,
    ...(order.consumptionPayment
      ? { paymentSource: 'platform-accounts', electronicUnits: order.consumptionPayment.electronicUnits, walletUnits: order.consumptionPayment.walletUnits }
      : wechat
        ? { paymentSource: 'wechat-pay', cashCents: refundCents, ...(partial ? { partial: true, cumulativeCents: cumulative } : {}) }
        : {})
  });
  const settled = {
    ...record,
    status: 'approved',
    approvedAt: new Date().toISOString(),
    refundMode: wechat ? 'wechat' : order.consumptionPayment ? 'account' : 'local',
    refundCents,
    scope: partial ? 'partial' : 'full',
    orderFullyRefunded: fullyRefunded,
    refundError: ''
  };
  if (wechat) settled.wechat = order.wechatRefund;
  store.put('refunds', record.id, settled);
  store.audit(actor.subject, wechat ? (partial ? '售后部分退款：原路退回完成' : '售后退款：原路退回完成') : order.consumptionPayment ? '售后退款：原账户退回' : '售后退款：本地记账', record.id);
  if (previousState === 'shipping') store.audit(actor.subject, partial ? '售后退款回补部分库存' : '售后退款回补库存', record.orderId);
  return settled;
}

export function refundAction(store, id, action, actor, input = {}) {
  return store.transaction(() => {
    const record = store.get('refunds', id);
    if (!record || record.status !== 'pending') fail('售后记录不存在或已处理', 409);
    const order = store.order(record.orderId);
    if(order?.source==='synthetic')fail('历史结构样本不可执行售后业务',409);
    if (action === 'approve' && record.type === 'exchange') {
      if (!order?.promotionWon || !['commenting', 'completed'].includes(order.state)) fail('仅签收后的中奖商品可确认换货', 409);
      order.firstReceivedAt = order.firstReceivedAt || order.receivedAt;
      order.state = 'shipping'; order.carrier = ''; order.trackingNo = ''; order.exchangeRequestId = id;
      store.saveOrder(order); store.put('refunds', id, { ...record, status: 'approved', approvedAt: new Date().toISOString() });
      store.audit(actor.subject, '确认换货，保留原支付和奖励', order.id); return record;
    }
    if (action === 'approve') {
      if (isActivePromotion(order?.promotionPayment) && order.promotionWon) fail('中奖商品不能申请退回', 409);
      if(store.all('platformDraws').some(d=>d.status==='completed'&&d.candidates?.some(c=>c.order_id===record.orderId)))fail('订单已有开奖记录，请先冲回该团开奖奖励',409);
      if(store.all('platformSettlements').some(s=>s.order_id===record.orderId&&s.statusb==='completed'))fail('订单已有结算入账，请先冲回对应结算',409);
      if (!order || !['shipping', 'receiving', 'commenting', 'completed'].includes(order.state)) fail('订单状态不允许退款', 409);
      // 退款范围在事务内定死：退哪些商品、退多少钱都写进售后单，
      // 之后微信请求、回调、对账都只认这份快照，避免中途改单导致重复退款。
      const scope = resolveRefundScope(order, record, input);
      // 渠道侧与订单侧是两个口径，必须分开记：
      //   订单侧 refundCents = 商品 + 运费（含券抵扣部分），用于积分冲回与流水；
      //   渠道侧 wechatRefundCents = 该笔在线支付还能退的现金，微信只经手现金。
      // 混合支付（券 + 现金）整单退时，两者本就不等——以前拿订单总额去卡微信可退额，
      // 结果混合单永远报「退款金额超过微信可退余额」，一份都退不了。
      const pendingWechat = wechatPendingCents(order);
      if (wechatRefundable(order) && pendingWechat <= 0) fail('该订单的在线收款已全额退回，不能重复退款', 409);
      // 部分退款：本次退的是其中几件，渠道侧按「本次订单退款额 × 现金占比」折算，
      // 不能把整单的待退现金全退掉。整单退则一次退完剩余现金。
      const paidCents = Number(order.wechatPayment?.amountCents ?? order.totalCents ?? 0);
      const wechatRefundCents = wechatRefundable(order)
        ? (scope.scope === 'partial'
          ? Math.min(pendingWechat, Math.round(Number(scope.refundCents) * paidCents / Math.max(1, Number(order.totalCents || 1))))
          : pendingWechat)
        : 0;
      const scoped = { ...record, ...scope, amount: (scope.refundCents / 100).toFixed(2), ...(wechatRefundable(order) ? { wechatRefundCents } : {}) };
      // 渠道实收订单：事务里只做「冻结」——把售后单推进到 refunding 并固定退款单号，
      // 真正的退款请求与落账由 wechat-refund.mjs 在事务外完成。
      // 之所以不在事务内发 HTTP：微信接口可能耗时数秒，长事务会锁库；
      // 且「钱退成功、本地回滚」是最坏结果，宁可先占位再退款。
      if (wechatRefundable(order)) {
        // deferPayment：供应链代发的单先等「对方审核通过」再退买家（2026-12-02 业务定），
        // 所以这里只冻结金额与退款单号，状态停在 awaiting-supplier，不发任何请求。
        const deferred = Boolean(input.deferPayment);
        const frozen = {
          ...scoped,
          status: deferred ? 'awaiting-supplier' : 'refunding',
          refundMode: 'wechat',
          outRefundNo: wechatOutRefundNo(scoped),
          refundRequestedAt: new Date().toISOString(),
          refundAttempts: 0,
          refundError: ''
        };
        store.put('refunds', id, frozen);
        store.audit(
          actor.subject,
          deferred
            ? '同意售后退款，已推送供应商审核，审核通过后才原路退回买家'
            : (scope.scope === 'partial' ? '同意部分退款（' + (scope.refundCents / 100).toFixed(2) + ' 元），待原路退回' : '同意售后退款，待原路退回'),
          order.id
        );
        return frozen;
      }
      const settled = applyRefundSettlement(store, scoped, order, actor);
      return settled;
    }
    if (action === 'reject') {
      record.status = 'rejected';
      store.put('refunds', id, record);
      store.audit(actor.subject, '售后操作：reject', id);
      return record;
    }
    return fail('无效售后操作');
  });
}
