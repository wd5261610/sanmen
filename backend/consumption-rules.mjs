import { isSpecialPackageProduct, specialPackageCashPolicy, specialPackagePolicy, specialPackageMixedModel } from './special-package.mjs';
export const consumptionProductIds = ['gift-2000', 'gift-5000', 'gift-10000'];
export const consumptionModel = 'consumption-50-50';
export const consumptionCashModel = 'consumption-voucher-wechat-v1';
export const supplierDiscoverIds = ['discover-jxhh-23359647', 'discover-jxhh-1793'];
// 藏秘头疗券（discover-therapy）2026-11-30 起转入特惠套餐区（100% 现金），不再属于好物优选，
// 因此从固定名单移出；否则商品保存时的专区校验会拦下「优选商品请保留原专区」。
export const discoverProductIds = ['discover-gift-988', 'discover-honey', 'discover-nutrition', ...supplierDiscoverIds];
export const discoverModel = 'discover-product-accounts';
export const discoverCashModel = 'discover-voucher-wechat-v1';
/**
 * 自营专区（2026-12-10 起）：支付与推广分账口径与好物优选完全对齐，但用独立模型名。
 *
 * 为什么必须另起一个名字，而不是直接复用 discoverCashModel：
 *   ① 历史自营订单 `paymentPolicy.model` 是 `consumption-voucher-wechat-v1`，退款要按快照原样重算；
 *   ② 那个字符串同时被**易货专区**和**特惠套餐混合单**占用（见 specialPackageMixedModel），
 *      改它的语义会把两条业务线一起带偏；
 *   ③ 报表、客户业绩、退款文案都靠 model 反推板块，共用会让自营订单被记进好物优选。
 * 新单走这个模型，老单继续走老模型，两条路互不干扰。
 */
export const savingsCashModel = 'savings-voucher-wechat-v1';
// 特惠套餐：100% 现金，无券参与（模型名来自 special-package.mjs）
export const specialPackageModel = 'special-package-cash-v1';
// 易货专区：100% 抵扣券，不支持现金。商品以 placement='barter' 标记，现金部分恒为 0。
export const barterArea = 'barter';
export const isBarterProduct = product => Boolean(product && typeof product === 'object' && product.placement === barterArea);
// Keep legacy identifiers for old records; new items require an explicit admin placement.
export function isConsumptionProduct(product) {
  const id = typeof product === 'string' ? product : product?.id;
  return consumptionProductIds.includes(id) || Boolean(product && typeof product === 'object' && product.placement === 'savings' && id !== 'gift-partner' && !discoverProductIds.includes(id));
}
// 好物优选：老商品沿用固定编号清单，新商品以后台专区（placement='discover'）为准。
// 口径必须与商品保存时的 placement 一致，否则「新增优选商品」能存却进不了专区。
export function isDiscoverProduct(product) {
  const id = typeof product === 'string' ? product : product?.id;
  if (!product || typeof product !== 'object') return discoverProductIds.includes(id);
  if (isSpecialPackageProduct(product) || isBarterProduct(product) || isConsumptionProduct(product)) return false;
  return discoverProductIds.includes(id) || product.placement === 'discover';
}
export const isConsumptionItem = item => consumptionProductIds.includes(item.productId) || item.purchaseArea === 'savings';
export function checkoutArea(product) {
  return isSpecialPackageProduct(product) ? 'gifts' : isBarterProduct(product) ? barterArea : isConsumptionProduct(product) ? 'savings' : isDiscoverProduct(product) ? 'benefits' : '';
}
/**
 * 专区中文名。**流水/退款/审核文案一律走这里**：
 * 以前每个记账点各写一条 if 链，新增易货专区后全部漏成「自营专区」，
 * 会员在易货板块付的券在明细里被显示成自营专区付款。
 */
export function areaLabel(area) {
  if (area === 'benefits') return '好物优选';
  if (area === barterArea) return '易货专区';
  if (area === 'gifts') return '特惠套餐';
  return '自营专区';
}
// 好物优选只开放「商家让利比例」一个后台字段：最低 5%，最高 35%。
// 买家券比例不再手工填写，恒等于「让利比例 ÷ 2」——让利额一分为二，
// 一半以抵扣券让给买家，一半进推广奖励池。这样让利与券抵扣永远对得上。
export const rebateRange = Object.freeze({ minBps: 500, maxBps: 3500, defaultBps: 1000 });
/**
 * 让利比例 → 买家券抵扣比例（两个专区共用，2026-12-10 起自营专区也走这套）。
 * 让利额一分为二：一半以抵扣券让给买家，一半进推广奖励池，让利与券抵扣永远对得上。
 * `label` 只影响报错文案，方便运营一眼看出是哪个专区填错了。
 */
export function rebateElectronicPercent(product, label = '好物优选') {
  // 未配置让利比例的老商品按默认 10% 计；已配置但越界则直接报错，绝不静默夹取。
  const raw = product?.rebateBps;
  const bps = raw === '' || raw == null || Number(raw) === 0 ? rebateRange.defaultBps : Number(raw);
  if (!Number.isInteger(bps) || bps < rebateRange.minBps || bps > rebateRange.maxBps) throw Object.assign(new Error(label + '让利比例须为 ' + rebateRange.minBps / 100 + '% 至 ' + rebateRange.maxBps / 100 + '%'), { status: 400 });
  // bps ÷ 100 = 让利百分数，再 ÷ 2 = 券比例；让利为奇数百分比时券比例为 x.5%。
  return Math.round(bps / 2) / 100;
}
export function discoverElectronicPercent(product) {
  return rebateElectronicPercent(product, '好物优选');
}
/** 自营专区的券比例：与好物优选同一口径，由「让利比例 ÷ 2」派生。 */
export function savingsElectronicPercent(product) {
  return rebateElectronicPercent(product, '自营专区');
}
// 好物优选支付方式：抵扣券比例配置不变（由让利比例派生），会员在收银台选择剩余部分的资金来源。
// electronic-cash    抵扣券 + 现金（默认）
// electronic-voucher 抵扣券 + 消费券（券余额不足时差额走现金，即混合支付）
// cash               不使用抵扣券，全额现金
export const discoverPaymentMethods = ['electronic-cash', 'electronic-voucher', 'cash'];
export function usesElectronic(method) { return method !== 'cash'; }
export function allowsVoucher(method) { return method === 'electronic-voucher'; }
/**
 * 券抵扣额一律取「整分」部分：现金只能到分，券账户却有四位小数。
 *
 * 如果先按四位小数抵券、再把余额四舍五入成现金，就会出现
 * 「¥10 券 + ¥0.006 消费券 + ¥89.99 现金 = ¥99.996」的短差（订单却是 ¥100）；
 * 回调扣券又按整分向下取，缺口还会被放大。拼团返券本就可能产生四位小数，
 * 所以这不是碰不到的边界，必须在分摊处一次截断。
 *
 * 统一规则（与门店支付同口径）：券只用整分部分，不足一分的零头留在会员账户，
 * 现金直接取余数 —— 抵扣券 + 消费券 + 现金 恒等于订单金额，永不四舍五入。
 */
export function wholeCentUnits(units) { return Math.floor(Math.max(0, Number(units) || 0) / 100) * 100; }
/**
 * 抵扣券不足时「按可用余额扣、差额转现金」的唯一口径（2026-12-07 用户定）。
 *
 * 适用范围只有**自营专区**与**好物优选**：这两个板块里，后台配的券比例是「最多能用多少券」，
 * 而不是「必须用满」——会员余额不够时不再整单卡死，直接把差额并进现金，
 * 好物优选还能再拿消费券去抵那部分现金（见 paymentSplit）。
 *
 * 特惠套餐**不做部分抵扣**：它是合同价，要么按商品配置比例付，要么整单转「全部现金」，
 * 不允许出现「40% 券只扣了 20%、现金多收 20%」这种不对应任何一档的成交结构（见 effectivePolicy）。
 *
 * 冻结策略不回写：订单快照仍是下单时的商品比例，这里只产出「本次实际怎么分」，
 * 因此 refundConsumptionPayment 必须按实扣凭证回补，不能拿快照逐项比对。
 */
export function partialElectronicPolicy(policy, availableUnitsInput, area) {
  if (!policy || (area !== 'savings' && area !== 'benefits')) return policy;
  const required = Number(policy.electronicUnits || 0);
  if (required <= 0) return policy;
  // 券额只取整分：与现金最小单位对齐，三项之和恒等于订单金额
  const available = wholeCentUnits(availableUnitsInput);
  if (available >= required) return policy;
  const consumptionUnits = Number(policy.consumptionUnits || 0);
  const cashCents = Math.round((Number(policy.totalUnits || 0) - available - consumptionUnits) / 100);
  if (!Number.isSafeInteger(cashCents) || cashCents < 0) throw Object.assign(new Error('支付分摊金额无效，请联系商家核对订单'), { status: 409 });
  return { ...policy, electronicUnits: available, cashCents, electronicShortfallUnits: required - available };
}
/**
 * 特惠套餐的消费券分摊（2026-12-08 用户定）：**消费券全额优先，有多少抵多少，不够再用现金补足**。
 *
 * **没有 40% 门槛。** 商品配置里的 `consumptionPercent`（三档都是 40%）只剩两个用途：
 *   ① 生成下单时的冻结快照（`paymentPolicy.consumptionUnits`）；
 *   ② 计算直推人的转券基数（售价 × 40%，见 package-cash-conversion.mjs）。
 * 买家实际能抵多少只看账户余额：**消费券额度 = min(可用余额, 订单金额)**，抵完的差额才是现金。
 * 所以余额 0 就全现金、余额 100 就抵 100、余额够整单就零现金，不再有「不足 40% 要补现金」的说法。
 *
 * 只在「用券方式」下生效：会员主动选「全部现金」时，policy 已被 effectivePolicy 重算成
 * 0 券，这里不能再把券加回来（否则「全部现金」形同虚设）。
 *
 * 冻结策略不回写：订单快照仍是下单时的商品比例，这里只产出「本次实际怎么分」，
 * 因此退款按实扣凭证回补（见 refundConsumptionPayment）。
 */
export function partialConsumptionPolicy(policy, availableVoucherUnits, area) {
  if (!policy || area !== 'gifts' || policy.model !== specialPackageMixedModel) return policy;
  const totalUnits = Number(policy.totalUnits || 0);
  if (!Number.isSafeInteger(totalUnits) || totalUnits <= 0) return policy;
  const electronicUnits = Number(policy.electronicUnits || 0);
  const nominal = Number(policy.consumptionUnits || 0);
  // 可用额度只取整分；上限是「扣掉抵扣券之后的订单金额」，不能把券抵出订单总额
  const available = Math.min(wholeCentUnits(availableVoucherUnits), Math.max(0, totalUnits - electronicUnits));
  if (available === nominal) return policy;
  const cashCents = Math.round((totalUnits - electronicUnits - available) / 100);
  if (!Number.isSafeInteger(cashCents) || cashCents < 0) throw Object.assign(new Error('支付分摊金额无效，请联系商家核对订单'), { status: 409 });
  return { ...policy, consumptionUnits: available, cashCents };
}
export function discoverPolicy(totalCents, electronicPercent, { useElectronic = true, model = discoverCashModel } = {}) {
  // 券比例由让利比例推导，允许 0.5 的倍数（如让利 5% → 券 2.5%）。
  if (typeof electronicPercent !== 'number' || !Number.isFinite(electronicPercent) || electronicPercent < 0 || electronicPercent > 50) throw Object.assign(new Error('让利派生的抵扣券比例须为0至50'), { status: 400 });
  return { ...cashPolicy(totalCents, useElectronic ? electronicPercent : 0, model), model };
}
/**
 * 自营专区的支付策略：与好物优选同一套分摊，只是模型名不同（见 savingsCashModel 注释）。
 *
 * 校验放宽到 0–100（好物优选是 0–50）：新单的券比例确实最高只有 17.5%，
 * 但**冻结快照回算**要能处理任何历史比例 —— 老的自营订单存在 100% 全券单，
 * 若这里沿用 50 的上限，退款时 frozenAccountPolicy 会直接抛「比例无效」把单卡死。
 */
export function savingsPolicy(totalCents, electronicPercent, options = {}) {
  const { useElectronic = true } = options;
  if (typeof electronicPercent !== 'number' || !Number.isFinite(electronicPercent) || electronicPercent < 0 || electronicPercent > 100) throw Object.assign(new Error('自营专区抵扣券比例须为0至100'), { status: 400 });
  return cashPolicy(totalCents, useElectronic ? electronicPercent : 0, savingsCashModel);
}
function legacyDiscoverPolicy(totalCents, electronicPercent) {
  consumptionPolicy(totalCents);
  if (!Number.isInteger(electronicPercent) || electronicPercent < 0 || electronicPercent > 100) throw Object.assign(new Error('优选支付比例无效'), { status: 400 });
  const totalUnits = totalCents * 100, electronicUnits = totalCents * electronicPercent;
  return { model: discoverModel, scale: 10000, totalUnits, electronicUnits, walletUnits: totalUnits - electronicUnits, electronicPercent, walletPercent: 100 - electronicPercent };
}
export function checkoutPolicy(totalCents, product, options) {
  // 易货专区恒为 100% 抵扣券：cashCents = 0，既满足「不支持现金」，
  // 也让会员推荐链（只认现金部分）天然不触发，避免与招商奖励双重计酬。
  if (isBarterProduct(product)) return { ...consumptionCashPolicy(totalCents, 100), area: barterArea };
  const area = checkoutArea(product);
  if (area === 'benefits') return discoverPolicy(totalCents, discoverElectronicPercent(product), options);
  // 自营专区（2026-12-10 起）：与好物优选同一口径 —— 券比例由让利比例派生、三种支付方式、
  // 券不足先消费券后现金、成交后按直推/间推分账。奖励仍走自营专属的 ×1 算力（reporting-reward-v3）。
  if (area === 'savings') return savingsPolicy(totalCents, savingsElectronicPercent(product), options);
  return consumptionCashPolicy(totalCents, consumptionElectronicPercent(product));
}
export function frozenAccountPolicy(totalCents, policy) {
  // 特惠套餐三币种单（2026-11-30 起）带 consumptionPercent 字段，与自营专区共用 model 名，
  // 只能靠这个字段区分——判错会让退款按「只有抵扣券」重算，现金额对不上而卡死。
  if (policy && Object.hasOwn(policy, 'consumptionPercent')) {
    return specialPackagePolicy(totalCents, { electronic: policy.electronicPercent, consumption: policy.consumptionPercent });
  }
  if (policy?.model === consumptionModel) return consumptionPolicy(totalCents);
  if (policy?.model === consumptionCashModel) return consumptionCashPolicy(totalCents, policy.electronicPercent);
  // 自营专区新单（2026-12-10 起）：按快照里的券比例还原，绝不回查商品当前让利比例。
  if (policy?.model === savingsCashModel) return savingsPolicy(totalCents, policy.electronicPercent);
  if (policy?.model === discoverModel) return legacyDiscoverPolicy(totalCents, policy.electronicPercent);
  if (policy?.model === discoverCashModel) return discoverPolicy(totalCents, policy.electronicPercent);
  // 特惠套餐：100% 现金，没有券参与。ownOrder 早已认这个模型，退款回补也必须认，
  // 否则套餐订单会在退款落账阶段被当成「非平台账户支付」而卡死。
  if (policy?.model === specialPackageModel) return specialPackageCashPolicy(totalCents);
  throw Object.assign(new Error('订单不能使用平台账户支付'), { status: 409 });
}
/** 订单是否为渠道实收（现金部分由微信收取，券在回调到账后扣） */
export const isWechatSettled = order => Boolean(order?.wechatPayment?.source === 'wechat-pay' || order?.consumptionPayment?.source === 'wechat-pay');
export function consumptionElectronicPercent(product) {
  const raw = product.electronicPercent;
  const percent = raw === '' || raw == null ? 50 : Number(raw);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw Object.assign(new Error('自营专区抵扣券比例须为0至100的整数'), { status: 400 });
  return percent;
}
export function consumptionCashPolicy(totalCents, electronicPercent) {
  consumptionPolicy(totalCents);
  if (!Number.isInteger(electronicPercent) || electronicPercent < 0 || electronicPercent > 100) throw Object.assign(new Error('自营专区支付比例无效'), { status: 400 });
  return cashPolicy(totalCents, electronicPercent);
}
// WeChat accepts whole cents; the voucher amount takes the exact remainder.
function cashPolicy(totalCents, electronicPercent, model = consumptionCashModel) {
  const totalUnits = totalCents * 100, cashCents = Math.round(totalCents * (100 - electronicPercent) / 100);
  return { model, scale: 10000, totalUnits, electronicUnits: totalUnits - cashCents * 100, cashCents, walletUnits: 0, electronicPercent, cashPercent: 100 - electronicPercent, walletPercent: 0 };
}
export function consumptionPolicy(totalCents) {
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0 || totalCents > 10000000000) throw Object.assign(new Error('消费订单金额无效'), { status: 400 });
  // Accounts have four decimal places. An odd cent splits into two half cents.
  return { model: consumptionModel, scale: 10000, totalUnits: totalCents * 100, electronicUnits: totalCents * 50, walletUnits: totalCents * 50, electronicPercent: 50, walletPercent: 50 };
}
