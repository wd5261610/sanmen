import { createOrder, cents, fail } from './domain.mjs';
import { publicProductVisible, publicShopName } from './business-model.mjs';
import { checkoutArea, areaLabel, checkoutPolicy, frozenAccountPolicy, discoverModel, discoverCashModel, savingsCashModel, savingsPolicy, savingsElectronicPercent, consumptionModel, consumptionCashModel, consumptionCashPolicy, discoverPolicy, discoverElectronicPercent, discoverPaymentMethods, usesElectronic, allowsVoucher, wholeCentUnits, partialElectronicPolicy, partialConsumptionPolicy, barterArea } from './consumption-rules.mjs';
import { pickupForbidden, pickupAllowedFor } from './fulfillment-rules.mjs';
import { accountUnits, formatAccount } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { reportingPolicy } from './reporting-points.mjs';
import { isSpecialPackageProduct, specialPackageCashPolicy, specialPackagePolicy, specialPackageRates, specialPackageElectronicPercent, hasFullCashRecord, hasSpecialPackagePayment } from './special-package.mjs';
import { isPickupOrder, ensurePickupCode, pickupSnapshot } from './pickup.mjs';
import { assertBarterAccelFeeReady } from './barter.mjs';
import { spendableUnits, consumeVouchers } from './voucher-reservation.mjs';
import { availableUnits, bucketsOf, spendableUnitsFor, barterReminder } from './voucher-buckets.mjs';
import { randomDiscountCentsFor } from './random-discount.mjs';
import { wechatPayEnabled } from './wechat-pay.mjs';
import { chooseSxf } from './suixingpay.mjs';
import { autoReceiveDays, returnWindowDays, transitDays } from './order-lifecycle.mjs';
import { freightFor, barterFreightCents } from './freight-zones.mjs';
import { parseRegion } from './express-shipping.mjs';

/**
 * 现金是否已有可用的线上收款渠道。
 *
 * 两条通道任一就绪即可：微信支付已配置，或该订单所属店铺已选随行付。
 * 只看微信会出现「线上只开通随行付 → 收银台判定不可付 → 会员根本点不到支付按钮」的死结，
 * 而预下单接口本身是认随行付的（见 pay-http.handleMemberPay），两边口径必须一致。
 */
function onlinePayEnabled(store, order) {
  if (wechatPayEnabled()) return true;
  if (!store || !order) return false;
  try { return Boolean(chooseSxf(store, order, String(order.id || ''), order.shopId || '')); } catch { return false; }
}

/**
 * 一笔订单在给定支付方式下的「三方分摊」唯一口径：抵扣券 / 消费券 / 现金各出多少。
 *
 * 为什么要单独抽出来：收银台展示、预下单（微信应收金额）、回调落账（实际扣券）三处
 * 必须算出同一个结果，否则会出现「界面说付249.20、微信实际收349.20」这类资损。
 * 消费券按**当前可用余额**抵扣、不足部分转现金，所以券额是即时计算的，不写死进冻结策略。
 */
export function paymentSplit(store, order, method = 'electronic-cash') {
  // 无冻结支付策略的订单（非商城账户支付体系的普通单）：全部走现金，不涉及券
  if (!order.paymentPolicy) return { policy: order.paymentPolicy, electronicUnits: 0, consumptionUnits: 0, voucherUnits: 0, cashCents: Number(order.totalCents || 0) };
  const voucherBalance = spendableUnits(store, order.memberId, 'currency_xfq', order.id);
  const base = partialElectronicPolicy(
    effectivePolicy(order.paymentPolicy, method, order.purchaseArea),
    // 可动用额度要扣掉其它待支付单冻结的券，否则两张单能拿同一份券去算现金优惠
    spendableUnitsFor(store, order.memberId, order.purchaseArea || '', order.id),
    order.purchaseArea
  );
  // 特惠套餐：消费券优先、能抵多少抵多少，不足用现金补足（2026-12-08 用户定）。
  // 「全部现金」方式下不能把券加回来，否则会员选了全现金却仍被扣券。
  const policy = usesElectronic(method) ? partialConsumptionPolicy(base, voucherBalance, order.purchaseArea) : base;
  const member = store.get('members', order.memberId) || {};
  const electronicUnits = policy.electronicUnits || 0;
  // 特惠套餐的消费券是**策略固定部分**（后台按商品配比），不是会员自选的抵扣，所以单独一层。
  const consumptionUnits = Number(policy.consumptionUnits) || 0;
  const cashUnits = (policy.cashCents || 0) * 100;
  // 消费券「抵现金」在好物优选与自营专区开放（2026-12-10 起两区同口径），且按余额抵扣、绝不透支。
  // 可用余额要扣掉「其它待支付订单已冻结的券」：否则两张单可以同时拿同一份券去算现金优惠，
  // 微信按抵券后的金额收款，回调时第二张单的券已经扣不到（见 voucher-reservation.mjs）。
  // 券额先截断到整分，现金按余数取 —— 三项之和恒等于订单金额，不留四舍五入短差（见 wholeCentUnits）。
  const voucherUnits = (order.purchaseArea === 'benefits' || order.purchaseArea === 'savings') && allowsVoucher(method)
    ? wholeCentUnits(Math.min(voucherBalance, cashUnits)) : 0;
  const cashCents = (cashUnits - voucherUnits) / 100;
  if (!Number.isSafeInteger(cashCents)) fail('支付分摊金额无效，请联系商家核对订单', 409);
  return { policy, electronicUnits, consumptionUnits, voucherUnits, cashCents };
}
function ownOrder(store, id, memberId) {
  const order = store.order(id);
  if (!order || order.memberId !== memberId) fail('订单不存在', 404);
  if (order.source === 'synthetic' || order.promotionGroupId || order.promotionPayment || ![consumptionModel, consumptionCashModel, discoverModel, discoverCashModel, savingsCashModel, 'special-package-cash-v1'].includes(order.paymentPolicy?.model)) fail('该订单不能使用商城账户支付', 409);
  const expected = order.paymentPolicy.model === 'special-package-cash-v1' ? specialPackageCashPolicy(order.totalCents) : frozenAccountPolicy(order.totalCents, order.paymentPolicy);
  // 历史「余额付款」单（walletUnits）在下游统一按 410「历史余额付款已停用」拒绝：
  // 在这里先报「金额不一致」，会员看不懂，客服也会误以为订单被人改过金额。
  if (!order.paymentPolicy.walletUnits && Object.entries(expected).some(([key, value]) => order.paymentPolicy[key] !== value)) fail('订单支付金额不一致，请联系商家', 409);
  return order;
}
// 生效策略：好物优选与自营专区都允许切到「全部现金」，此时抵扣券一律不参与、按 0% 重算。
// 展示、试算与扣账必须共用这一份策略，否则会出现「界面显示要用券、实际不扣券」的账实不符。
function effectivePolicy(policy, method, area) {
  if (!policy || usesElectronic(method)) return policy;
  const totalCents = Number(policy.totalUnits || 0) / 100;
  if (area === 'benefits') return discoverPolicy(totalCents, 0, { useElectronic: false });
  // 自营专区：不用券、按商品原价全额付现金（2026-12-10 起与好物优选同口径）。
  if (area === 'savings') return savingsPolicy(totalCents, 0, { useElectronic: false });
  // 特惠套餐：按比例的单同样给「全部现金」出口；历史全额现金单原样返回。
  if (area === 'gifts') return policy.model === 'special-package-cash-v1' ? policy : specialPackagePolicy(totalCents, 0, { mixed: true });
  return policy;
}
// 好物优选支付方式选项：抵扣券比例由让利派生（配置不变），会员选择剩余部分的资金来源。
// 券余额不足时按可用余额抵扣、差额继续走现金，即混合支付。
function methodOptions(member, policy, area, current, spendableVoucher, channelReady = wechatPayEnabled(), applied = null, discountCents = 0) {
  // 随机立减只减现金部分，且保证每条支付方式下实付至少 1 分。
  const netCashCents = value => {
    const cash = Math.max(0, Math.round(Number(value) || 0));
    const discount = Math.min(Math.max(0, Math.round(Number(discountCents) || 0)), Math.max(0, cash - 1));
    return cash - discount;
  };
  // 易货专区：只收抵扣券，收银台只给「抵扣券支付」一个选项，不给现金/消费券入口。
  // id 沿用已在付款白名单里的 electronic-cash（该专区现金恒为 0，不会走到在线收款），
  // 这样不必扩充支付方式枚举，也不会出现「下单放行、付款拒绝」的口径断裂。
  if (area === barterArea) {
    const electronicShort = availableUnits(member, 'barter') < (policy.electronicUnits || 0);
    return [{ id: 'electronic-cash', current: current === 'electronic-cash', label: '抵扣券支付', note: '易货专区全部以抵扣券结算，不支持现金支付', disabledNote: electronicShort ? '抵扣券不足，请先补足账户' : '', electronicRequired: formatAccount((policy.electronicUnits || 0) / 10000), voucherApplied: '0.00', cashRequired: '0.00', available: !electronicShort }];
  }
  if (area === 'gifts') {
    // 特惠套餐（2026-12-08 定稿）：**消费券全额优先、有多少抵多少，不足用现金补足**。
    // 没有 40% 门槛 —— 商品配置的 40% 只是冻结快照与直推转券的基数，不限制买家能抵多少。
    // 也不再给「抵扣券 + 现金」这条：套餐只认消费券和现金。
    const voucher = spendableVoucher ?? accountUnits(member.consumption || 0);
    // 历史 100% 现金套餐（13800）没有券可谈，不渲染支付方式选择
    if (policy.model === 'special-package-cash-v1' && !policy.electronicUnits && !policy.consumptionUnits) return [];
    const appliedPolicy = partialConsumptionPolicy(policy, voucher, area);
    const appliedUnits = Number(appliedPolicy.consumptionUnits || 0);
    const mixCash = (netCashCents(appliedPolicy.cashCents) / 100).toFixed(2);
    const voucherText = formatAccount(appliedUnits / 10000);
    const needsCash = Number(appliedPolicy.cashCents) > 0;
    const mixNote = appliedUnits <= 0
      ? '账户里没有可用消费券，本单需用现金支付 ¥' + mixCash
      : '消费券全额抵扣 ' + voucherText + ' 券' + (needsCash ? '，余款 ¥' + mixCash + ' 用现金补足' : '，无需再付现金');
    const cashPolicy = effectivePolicy(policy, 'cash', area);
    return [
      { id: 'electronic-cash', current: current === 'electronic-cash', label: '消费券 + 现金', note: mixNote, disabledNote: '', electronicRequired: '0.00', voucherApplied: voucherText, cashRequired: mixCash, available: Number(appliedPolicy.cashCents) <= 0 || channelReady },
      { id: 'cash', current: current === 'cash', label: '全部现金', note: '不使用消费券，按商品原价全额用现金支付', disabledNote: channelReady ? '' : '在线支付尚未开通，暂不能选该方式', electronicRequired: '0.00', voucherApplied: '0.00', cashRequired: (netCashCents(cashPolicy.cashCents) / 100).toFixed(2), available: channelReady },
    ];
  }
  // 自营专区（2026-12-10 起）：与好物优选共用同一套支付选项 ——
  // 三种方式恒常展示（券+现金 / 券+消费券 / 全部现金），券不足时按可用余额抵扣、
  // 差额先用消费券、不足再用现金。原来「券够就不显示出口」的做法一并取消，
  // 因为好物优选从来没有这种做法，两个专区规则要对齐就不能留分支。
  if (area !== 'benefits' && area !== 'savings') return [];
  const voucher = spendableVoucher ?? accountUnits(member.consumption || 0);
  const electronicAvailable = availableUnits(member, area);
  // 抵扣券不足时同样按可用余额扣，差额先用消费券、不足再现金（2026-12-07）
  const electronicShort = electronicAvailable < (policy.electronicUnits || 0);
  return discoverPaymentMethods.map(id => {
    const next = partialElectronicPolicy(effectivePolicy(policy, id, area), electronicAvailable, area);
    const cashUnits = (next.cashCents || 0) * 100;
    const appliedVoucher = allowsVoucher(id) ? wholeCentUnits(Math.min(voucher, cashUnits)) : 0;
    const cashAfterUnits = cashUnits - appliedVoucher;
    const netCashUnits = netCashCents(Math.floor(cashAfterUnits / 100)) * 100;
    const needsCash = netCashUnits > 0;
    const available = !needsCash || channelReady;
    const note = electronicShort
      ? '抵扣券不足，按可用余额 ' + formatAccount((next.electronicUnits || 0) / 10000) + ' 券抵扣，差额' + (allowsVoucher(id) ? '先用消费券、不足再现金补足' : '用现金补足')
      : { 'electronic-cash': '抵扣券抵扣后，余款用现金支付', 'electronic-voucher': '抵扣券抵扣后，余款先用消费券支付，不足部分再用现金', cash: '不使用抵扣券，全额用现金支付' }[id];
    return { id, current: id === current, label: { 'electronic-cash': '现金 + 抵扣券', 'electronic-voucher': '消费券 + 抵扣券', cash: '全部现金' }[id], note, disabledNote: available ? '' : (needsCash && !channelReady ? '在线支付尚未开通，暂不能选该方式' : note), electronicRequired: formatAccount((next.electronicUnits || 0) / 10000), voucherApplied: formatAccount(appliedVoucher / 10000), cashRequired: (netCashUnits / 100 / 100).toFixed(2), available };
  });
}
function paymentView(member, policy, method = 'electronic-cash', area = '', spendableVoucher = null, channelReady = wechatPayEnabled(), spendableElectronic = null, discountCents = 0) {
  // 顶层口径与所选支付方式保持一致：切到「全部现金」后抵扣券为 0、现金为全额。
  // 但支付方式列表要按**订单冻结的原始比例**渲染，否则切到全现金后「抵扣券 + 现金」那项会显示成 0 券。
  const frozenPolicy = policy;
  // 抵扣券可用额度按板块取：易货看身份（普通只能用易货专用桶），其它板块只认通用桶
  const electronic = spendableElectronic === null ? availableUnits(member, area) : Math.max(0, Number(spendableElectronic) || 0);
  // 本次实际生效的策略：自营专区 / 好物优选在券不足时按可用余额部分抵扣，差额转现金。
  policy = partialElectronicPolicy(effectivePolicy(frozenPolicy, method, area), electronic, area);
  const allBuckets = bucketsOf(member);
  // 可动用消费券：已扣掉其它待支付订单冻结的部分；调用方没传时按账户余额兜底。
  const voucher = spendableVoucher ?? accountUnits(member.consumption || 0);
  // 特惠套餐：消费券优先、能抵多少抵多少（2026-12-08）。选「全部现金」时不参与。
  if (usesElectronic(method)) policy = partialConsumptionPolicy(policy, voucher, area);
  const shortages = [];
  // 会员端只显示抵扣券总额，所以券不够时必须说清「为什么总额够却不给花」，否则会被当成余额丢了。
  // 自营专区 / 好物优选已改为「券不足部分用现金补足」（见 partialElectronicPolicy），不再拦截；
  // 易货专区仍按分桶硬拦，这里保留原提示。
  const requiredUnits = policy.electronicUnits || 0;
  const electronicShortfallUnits = Number(policy.electronicShortfallUnits || 0);
  const totalEnough = allBuckets.total >= requiredUnits;
  if (!electronicShortfallUnits && electronic < requiredUnits) {
    shortages.push(area === barterArea && totalEnough
      ? '易货专区只能用抵扣券账户的 50%，其余通用券请到好物优选、门店等板块使用'
      : area !== barterArea && totalEnough
        ? '通用抵扣券不足，易货专用券只能在易货专区使用'
        : '抵扣券不足');
  }
  // 特惠套餐的消费券（2026-12-08 定稿）：**没有门槛、也不存在缺口**。
  // 会员有多少消费券就先抵多少，抵不掉的余额全部并进现金，所以这里恒为 0；
  // 保留字段是为了让小程序与报表的读口径不被改崩。
  const consumptionShortfallUnits = Number(policy.consumptionShortfallUnits || 0);
  // 提醒与提醒后缀分开：不够时是「拦截原因 + 下一步怎么办」，够但到达设定值时只是提示。
  const barterShortageTail = !shortages.length ? ''
    : area !== barterArea ? ''
      : totalEnough ? '，请调整数量或先到其它板块使用剩余券' : '，请补足账户后再支付';
  const reminder = area === barterArea ? barterReminder(member, requiredUnits) : '';
  const cashUnits = (policy.cashCents || 0) * 100;
  // 消费券抵扣额（展示口径）：
  //   · 好物优选：会员自选的「用消费券抵现金」，从余款里抵，参与下面的现金计算；
  //   · 特惠套餐：商品配比里的消费券部分，已经在 policy.cashCents 之外扣过，
  //     这里只做展示，绝不能再从现金里减一次（否则收银台少收钱）。
  // 消费券抵现金：好物优选与自营专区共用（2026-12-10 起两区同口径）。
  const cashVoucherApplied = (area === 'benefits' || area === 'savings') && allowsVoucher(method) ? wholeCentUnits(Math.min(voucher, cashUnits)) : 0;
  const voucherApplied = area === 'gifts' && usesElectronic(method) ? Number(policy.consumptionUnits || 0) : cashVoucherApplied;
  const grossCashAfterUnits = cashUnits - cashVoucherApplied;
  // 随机立减只作用于现金部分；现金不足时自动收窄，保证实付至少 1 分。
  // 已下单的订单要按锁定值展示（即使开关后来关掉），新报价由调用方传入 0。
  const appliedDiscountCents = Math.min(
    Math.max(0, Math.round(Number(discountCents) || 0)),
    Math.max(0, Math.floor(grossCashAfterUnits / 100) - 1)
  );
  const cashAfterUnits = grossCashAfterUnits - appliedDiscountCents * 100;
  // 易货专区恒为 100% 抵扣券：虽然 model 命中 consumptionCashModel，但现金为 0，
  // 按 model 判会让收银台显示「现金 ¥0.00」、合计显示 ¥0.00，必须排除。
  const barter = area === barterArea || policy.area === barterArea;
  const cashPayment = !barter && ([consumptionCashModel, discoverCashModel, savingsCashModel, 'special-package-cash-v1'].includes(policy.model) || policy.cashCents > 0);
  // The member cash wallet is retired: orders frozen against it can no longer be paid or refunded.
  const retired = [discoverModel, consumptionModel].includes(policy.model) || (policy.walletUnits || 0) > 0;
  // 方案 A：只有「纯现金」（无券、无积分参与）的订单才走真实在线支付；
  // 混合支付订单继续走内部记账，账目不会串。
  const needsCash = cashAfterUnits > 0;
  // plainCash 表示「一分券都不参与、全靠现金」；保留给需要区分全额现金语义的地方。
  const plainCash = needsCash && !(policy.electronicUnits || 0) && !(policy.walletUnits || 0) && !voucherApplied;
  // 在线支付启用后，凡是要收现金的订单都走真实收款——包括「券抵扣 + 现金」的混合支付，
  // 渠道只收现金部分，券由回调到账后扣减（见 pay-http.applyMallWechatPayment）。
  // channelReady = 微信支付或随行付任一就绪（两条通道分别在预下单时再校验）。
  const wechatPay = needsCash && channelReady;
  // 套餐结算口径文案由后端拼好：小程序不必在前端拼比例，也避免漏掉「消费券优先」那一段。
  // 2026-12-08 起不再向会员展示 40% 这类比例 —— 那是内部冻结快照与直推转券的基数，
  // 买家只关心「我账上有多少券、这一单能抵多少、还差多少现金」。
  const packageCashText = (cashAfterUnits / 100 / 100).toFixed(2);
  const packageConsumptionText = formatAccount(Number(policy.consumptionUnits || 0) / 10000);
  const packageNote = area !== 'gifts' ? ''
    : policy.model === 'special-package-cash-v1'
      ? '特惠套餐全额现金，提交订单后在付款页在线支付；未付款不会自动扣款。'
      : '本套餐消费券全额抵扣：账户里有多少消费券就先抵多少，不足部分用现金补足。'
      + '本单消费券抵扣 ' + packageConsumptionText + ' 券' + (cashAfterUnits > 0 ? '，还需现金 ¥' + packageCashText + '。' : '，无需再付现金。');
  const isGift = area === 'gifts';
  return { electronicAvailable: formatAccount(electronic / 10000), electronicRequired: formatAccount((policy.electronicUnits || 0) / 10000), electronicShortfall: formatAccount(electronicShortfallUnits / 10000), partialElectronic: electronicShortfallUnits > 0, partialNote: electronicShortfallUnits > 0 ? '抵扣券不足，先按可用余额 ' + formatAccount((policy.electronicUnits || 0) / 10000) + ' 券抵扣，差额 ' + formatAccount(electronicShortfallUnits / 10000) + ' 券' + (area === 'benefits' || area === 'savings' ? '可用消费券或现金补足' : '用现金补足') : '', consumptionAvailable: formatAccount(voucher / 10000), consumptionRequired: formatAccount((Number(policy.consumptionUnits || 0) + consumptionShortfallUnits) / 10000), consumptionApplied: formatAccount(Number(policy.consumptionUnits || 0) / 10000), consumptionShortfall: formatAccount(consumptionShortfallUnits / 10000), specialPackage: isGift, cashRequired: (cashAfterUnits / 100 / 100).toFixed(2), randomDiscountCents: appliedDiscountCents, randomDiscount: (appliedDiscountCents / 100).toFixed(2), voucherAvailable: formatAccount(voucher / 10000), voucherApplied: formatAccount(voucherApplied / 10000), voucherShortage: formatAccount(Math.max(0, isGift ? cashAfterUnits : cashUnits - voucherApplied) / 10000), method, barter, balanceLabel: area === 'benefits' || isGift ? '消费券余额 ' : '抵扣券余额 ', balanceAmount: area === 'benefits' || isGift ? formatAccount(voucher / 10000) : formatAccount(electronic / 10000), methods: methodOptions(member, frozenPolicy, area, method, voucher, channelReady, policy, appliedDiscountCents), cashPayment, wechatPay, plainCash, packageNote, providerAvailable: !retired && (!cashPayment || !needsCash || wechatPay), unavailableReason: retired ? '历史余额付款已停用，请取消后重新下单' : cashPayment && needsCash && !wechatPay ? '在线支付尚未开通，暂无法完成付款' : '', sufficient: !shortages.length, shortage: shortages.join('，'), shortageTail: barterShortageTail, reminder, policy: policy.model === 'special-package-cash-v1' ? { ...policy, cashPercent: 100, electronicPercent: 0, walletPercent: 0 } : policy };
}
function selection(store, memberId, input, requireAddress) {
  const member = store.get('members', memberId);
  if (!member || member.status !== 'normal') fail('会员不可用', 403);
  const product = store.get('products', input.productId);
  const area = isSpecialPackageProduct(product) ? 'gifts' : checkoutArea(product);
  if (!area) fail('请选择已开放购买的商城商品');
  if (!product || product.status !== 'normal' || !product.categories?.includes(area)) fail('商品已下架或不属于该专区', 409);
  const quantity = Number(input.quantity), skus = product.skus || [];
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) fail('购买数量不正确');
  const sku = input.skuId ? skus.find(s => s.id === input.skuId) : null;
  if (skus.length && !sku || input.skuId && !sku) fail('请选择有效商品规格');
  const stock = sku?.stock ?? product.stock;
  if (!Number.isInteger(stock) || quantity > stock) fail('商品库存不足', 409);
  const price = sku ? sku.price : product.memberPrice;
  if (price === '' || price === null || price === undefined || cents(price) <= 0) fail('商品价格尚未配置');
  // 默认履约方式：能自提就默认自提，会员主动选「配送」才走配送（2026-12-07 用户口径）。
  // 不能自提的（供应链代发 / 运营勾「仅配送」）直接给配送，不让客户先选自提再被拒。
  const noPickup = pickupForbidden(store, product.id);
  const pickupAllowed = pickupAllowedFor(noPickup);
  const fulfillment = input.fulfillment || (pickupAllowed ? 'pickup' : 'delivery');
  if (!['pickup', 'delivery'].includes(fulfillment)) fail('请选择自提或配送');
  if (fulfillment === 'pickup' && !pickupAllowed) fail('该商品仅支持配送');
  // 自提必须落到具体门店；报价阶段允许暂未选择，下单阶段由 createOrder 硬拦。
  const point = fulfillment === 'pickup' && input.pickupPointId ? pickupSnapshot(store, input.pickupPointId) : null;
  const pickupContact = {
    name: String(input.pickupContact?.name || member.name || '').trim().slice(0, 50),
    phone: String(input.pickupContact?.phone || member.phone || '').trim().slice(0, 20)
  };
  if (input.couponId) fail('当前没有已领取的可用优惠');
  const shop = store.get('platformShops', product.shopId || 'local-main');
  if (!shop || shop.status !== 'normal') fail('商品所属店铺不可用', 409);
  // 自营模式下只允许平台主店的商品成交：商家商品即使仍是 normal 也不能下单，
  // 否则平台代收货款后再结算给第三方商家，正是二清与审核驳回的核心链路。
  if (!publicProductVisible(store, product)) fail('商品已下架或不属于该专区', 409);
  let address = null;
  if (fulfillment === 'delivery' && input.addressId) {
    address = store.get('memberAddresses', String(input.addressId));
    if (!address || address.memberId !== memberId) fail('收货地址不存在，请重新选择', 404);
  }
  if (fulfillment === 'delivery' && requireAddress && !address) fail('请选择收货地址');
  const unitCents = cents(price), subtotal = unitCents * quantity;
  let shippingCents = 0, freightZone = '', freightSurcharge = 0;
  if (fulfillment === 'delivery' && product.freightId) {
    const template = store.get('freight', product.freightId);
    if (!template || template.status !== 'normal') fail('运费模板不可用，请联系商家', 409);
    // 报价与下单必须走同一个函数：两处各写一遍首重公式，改一边就会「页面 8 元、扣款 10 元」。
    const weightKg = quantity * (template.valuation === 'piece' ? 1 : (Number(product.weight) || 1));
    const fee = freightFor(store, template, { province: parseRegion(address?.address || '').province, weightKg, subtotalCents: subtotal });
    shippingCents = fee.cents;
    freightZone = fee.zone;
    freightSurcharge = fee.surcharge;
  }
  // 易货单收券：1 元运费 = 3 券，折算后才是能加进券总额的数字。
  const freightCents = area === barterArea ? barterFreightCents(shippingCents) : shippingCents;
  // 特惠套餐按商品自己的比例冻结：未配置 = 100% 现金（历史口径），配置后 = 抵扣券 + 现金
  // 三币种：把商品的抵扣券 + 消费券两个比例一起冻结，只传抵扣券会漏掉消费券那一层。
  const giftsPolicy = area === 'gifts' ? specialPackagePolicy(subtotal + freightCents, specialPackageRates(product)) : null;
  return { member, shop, address, point, pickupContact, fulfillment, product, sku, stock, unitCents, subtotal, freightCents, shippingCents, freightZone, freightSurcharge, quantity, area, noPickup, pickupAllowed, policy: giftsPolicy || checkoutPolicy(subtotal + freightCents, product) };
}
export function quoteConsumption(store, memberId, input) {
  const s = selection(store, memberId, input, false);
  const reportingPoints = reportingPolicy([{ productId: s.product.id, purchaseArea: s.area, subtotalCents: s.subtotal }], s.area);
  const requestSeed = typeof input.requestId === 'string' ? input.requestId.trim().slice(0, 100) : '';
  const rawDiscountCents = requestSeed && s.area !== barterArea
    ? randomDiscountCentsFor(`${memberId}:${requestSeed}`, Number(s.policy?.cashCents || 0))
    : 0;
  const payment = paymentView(s.member, s.policy, 'electronic-cash', s.area, spendableUnits(store, memberId, 'currency_xfq', ''), onlinePayEnabled(store, { id: '', shopId: s.shop?.id || '' }), spendableUnitsFor(store, memberId, s.area, ''), rawDiscountCents);
  // 用抵扣券后现金可能变小，立减要按实际能减的金额展示，避免“减 0.46、实付只少 0.09”。
  const appliedDiscountCents = Number(payment.randomDiscountCents || 0);
  const payableTotalCents = Math.max(0, Math.round(Number(payment.cashRequired || 0) * 100));
  const pickupPayableCents = payableTotalCents;
  const orderAmountOnly = s.area !== barterArea && s.area !== 'gifts' && payableTotalCents > 0;
  return { productId: s.product.id, name: s.product.name, image: s.sku?.image || s.product.image, skuId: s.sku?.id || '', skuName: s.sku?.name || '常规', stock: s.stock, quantity: s.quantity, unitPrice: (s.unitCents / 100).toFixed(2), subtotal: (s.subtotal / 100).toFixed(2), freight: (s.freightCents / 100).toFixed(2), shippingCost: (s.shippingCents / 100).toFixed(2), freightZone: s.freightZone || '', freightSurcharge: (s.freightSurcharge / 100).toFixed(2), total: ((s.subtotal + s.freightCents) / 100).toFixed(2), pickupTotal: (s.subtotal / 100).toFixed(2), payableTotal: (payableTotalCents / 100).toFixed(2), pickupPayableTotal: (pickupPayableCents / 100).toFixed(2), orderAmountCents: payableTotalCents, orderAmountOnly, randomDiscountCents: appliedDiscountCents, randomDiscount: (appliedDiscountCents / 100).toFixed(2), shopname: publicShopName(store), fulfillment: s.fulfillment, pickupPoint: s.point, pickupContact: s.pickupContact, pickupPointRequired: s.fulfillment === 'pickup', pickupAllowed: s.pickupAllowed, pickupDisabled: Boolean(s.noPickup), specialPackage: s.area === 'gifts', address: s.address ? { id: s.address.id, name: s.address.name, phone: s.address.phone, address: s.address.address } : null, addressRequired: s.fulfillment === 'delivery' && !s.address, discount: '0.00', coupons: [], reportingPoints, payment };
}
export function createConsumptionOrder(store, memberId, input) {
  if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(input.requestId)) fail('订单提交标识不正确');
  const previous = store.orders(memberId).find(o => o.requestId === input.requestId);
  if (previous) return ownOrder(store, previous.id, memberId);
  const s = selection(store, memberId, input, true);
  return createOrder(store, memberId, { requestId: input.requestId, purchaseArea: s.area, fulfillment: s.fulfillment, items: [{ productId: s.product.id, skuId: s.sku?.id || '', quantity: s.quantity }], pickupPointId: s.point?.id || '', pickupContact: s.pickupContact, address: s.fulfillment === 'pickup' ? { name: s.pickupContact.name || '会员', phone: s.pickupContact.phone, address: s.point?.name || '' } : s.address, note: String(input.note || '').slice(0, 1000) });
}
export function consumptionCashier(store, memberId, id, method = '') {
  const order = ownOrder(store, id, memberId), member = store.get('members', memberId);
  // 排除本订单自己的冻结：这笔券本来就是留给它的，展示与预下单必须同一个口径。
  // 传 '' 会把自己的预留也算成别人占用，出现「页面说券 0、预下单却算出券 59.4」的鬼影。
  const payment = paymentView(member, order.paymentPolicy, method || order.paymentMethod || 'electronic-cash', order.purchaseArea, spendableUnits(store, memberId, 'currency_xfq', id), onlinePayEnabled(store, order), spendableUnitsFor(store, memberId, order.purchaseArea || '', id), Number(order.randomDiscountCents || 0));
  // 在线支付成功后不会写 consumptionPayment，须单独认可 wechatPayment，否则收银台会把已付款订单显示成「已关闭」
  const wechatPaid = order.wechatPayment?.tradeState === 'SUCCESS';
  const paid = !['unpaid', 'refunded', 'cancelled'].includes(order.state) && (Boolean(order.consumptionPayment && !order.consumptionPayment.returnedAt || hasFullCashRecord(order)) || wechatPaid);
  const presentation = {
    shopname: publicShopName(store),
    quantity: order.items.reduce((sum, item) => sum + item.quantity, 0),
    subtotal: ((order.totalCents - (order.freightCents || 0)) / 100).toFixed(2), freight: ((order.freightCents || 0) / 100).toFixed(2),
    address: order.address,
    items: order.items.map(item => ({ productId: item.productId, name: item.name, image: item.image, skuName: item.skuName || '常规', quantity: item.quantity, unitPrice: (item.unitCents / 100).toFixed(2) }))
  };
  return { ...presentation, orderAmountCents: Math.max(0, Math.round(Number(payment.cashRequired || 0) * 100)), orderAmountOnly: Number(payment.cashRequired || 0) > 0, randomDiscountCents: Number(order.randomDiscountCents || 0), randomDiscount: (Number(order.randomDiscountCents || 0) / 100).toFixed(2), orderId: order.id, total: order.total, state: order.state, paid, specialPackage: order.purchaseArea === 'gifts', // 只有本地记账才算 localRecording；渠道实收虽然同样生成 cashPayment，但钱是真到账的。
  localRecording: hasFullCashRecord(order) && order.cashPayment?.source !== 'wechat-pay', pickupManaged: isPickupOrder(order), pickupPoint: order.pickup || null, pickupRedeemed: Boolean(order.pickupReceipt), reportingPointsPolicy: order.reportingPointsPolicy, reportingPointsReward: order.reportingPointsReward, autoReceiveDays, returnWindowDays, transitDays, fulfillment: order.fulfillment, tradeNo: order.wechatPayment?.transactionId || order.consumptionPayment?.tradeNo || order.paymentTradeNo, paidAt: order.paymentAt || '', payment, canPay: order.state === 'unpaid' && payment.sufficient && payment.providerAvailable };
}
/**
 * 本次付款实际生效的支付策略。
 *
 * 关键：**不回写订单的 paymentPolicy**。订单策略是下单时按商品让利比例冻结的快照，
 * 一旦因为会员选了「全部现金」就被改成 0% 券，再切回「抵扣券 + 现金」时就恢复不回去了——
 * 只能去读商品当前让利比例，这又违反「结算不得回查商家当前配置」的冻结原则。
 * 所以切换支付方式只影响本次分摊，订单冻结策略原样保留。
 */
export function policyForMethod(order, method) {
  const policy = order.paymentPolicy;
  if (usesElectronic(method) || !policy) return policy;
  const totalCents = Number(policy.totalUnits || 0) / 100;
  if (order.purchaseArea === 'benefits') return discoverPolicy(totalCents, 0, { useElectronic: false });
  // 自营专区：全现金方式下抵扣券不参与，按商品原价收款；订单冻结策略同样不回写。
  if (order.purchaseArea === 'savings') return savingsPolicy(totalCents, 0, { useElectronic: false });
  // 特惠套餐：按比例的单切「全部现金」时同样不改写订单快照，只在本次分摊里把券归零。
  if (order.purchaseArea === 'gifts' && policy.model !== 'special-package-cash-v1') return specialPackagePolicy(totalCents, 0, { mixed: true });
  return policy;
}
export function payConsumptionOrder(store, memberId, id, actor, input = {}) {
  return store.transaction(() => {
    const order = ownOrder(store, id, memberId);
    if (order.consumptionPayment && !order.consumptionPayment.returnedAt && ['shipping', 'receiving', 'commenting', 'completed'].includes(order.state)) return order;
    if (order.state !== 'unpaid') fail('当前订单不能付款', 409);
    if (order.reviewStatus === 'pending') fail('该订单金额较大，需平台人工审核通过后再支付', 409);
    if (order.reviewStatus === 'rejected') fail('该订单未通过平台审核，已不能支付', 409);
    if (order.paymentPolicy.model === discoverModel || order.paymentPolicy.walletUnits) fail('历史余额付款已停用，请取消后重新下单', 410);
    const isBenefits = order.purchaseArea === 'benefits';
    // 支付方式：好物优选与自营专区三种都可用（2026-12-10 起两区同口径）；
    // 特惠套餐只额外开放「全部现金」。
    const method = String(input.paymentMethod || order.paymentMethod || 'electronic-cash');
    if (!discoverPaymentMethods.includes(method)) fail('支付方式不正确', 400);
    const giftsCashOnly = order.purchaseArea === 'gifts' && method === 'cash';
    if (method !== 'electronic-cash' && !isBenefits && order.purchaseArea !== 'savings' && !giftsCashOnly) fail('该专区不支持所选支付方式', 409);
    const member = store.get('members', memberId), shop = store.get('platformShops', order.shopId);
    if (!member || member.status !== 'normal' || !shop || shop.status !== 'normal') fail('会员或店铺不可用', 409);
    // 支付方式只影响本次分摊，不回写订单冻结策略（详见 policyForMethod 说明）
    const policy = policyForMethod(order, method);
    // 分摊口径统一走 paymentSplit：界面、预下单、落账三处同一个数
    const split = paymentSplit(store, { ...order, paymentPolicy: policy }, method);
    // 券被别的待支付单冻结时不能悄悄转成现金：那等于绕过冻结，也让会员多掏钱。
    // 先给一句能落地的话，再谈收款方式。
    // 特惠套餐不用抵扣券（2026-12-08 改为消费券支付），这条只对会用到抵扣券的专区生效，
    // 否则「账户里有抵扣券但被别的单占住」会把套餐单误拦在付款前。
    if (order.purchaseArea !== 'gifts' && split.cashCents > 0 && spendableUnitsFor(store, memberId, order.purchaseArea || '', id) <= 0) {
      if (availableUnits(member, order.purchaseArea || '') > 0) fail('抵扣券已被其它待支付订单占用，请先完成或取消那笔订单', 409);
    }
    // 现金已有线上收款渠道时，凡是「还要收现金」的订单一律走真实收款，禁止内部记账绕过（避免账实不符）。
    // 混合支付（券+现金）同样适用：券在回调到账后才扣，现金由渠道收。
    if (onlinePayEnabled(store, order) && split.cashCents > 0) fail('该订单请使用在线支付完成付款', 409);
    const payment = paymentView(member, policy, method, order.purchaseArea, spendableUnits(store, memberId, 'currency_xfq', id), onlinePayEnabled(store, order), spendableUnitsFor(store, memberId, order.purchaseArea || '', id));
    if (!payment.providerAvailable) fail(payment.unavailableReason, 503);
    if (!payment.sufficient) fail(payment.shortage + '，请先补足账户后再付款', 409);
    // 易货上架算力费：付款前再验一次商家算力积分。下单时通过、付款时可能已被别的订单扣走，
    // 而券一旦扣掉再结算失败就要走退款，来回折腾；这里是「不让自己付得出去」的最后一道闸。
    if (order.purchaseArea === barterArea) {
      const barterMerchantId = (order.items || []).find(item => item.barterMerchantId)?.barterMerchantId || '';
      const policyUnits = Number(order.paymentPolicy?.electronicUnits || order.paymentPolicy?.totalUnits || Number(order.totalCents) * 100) || 0;
      // 上架费按商品成交额计提，运费是代收的快递成本，不参与计提（与结算侧 goodsUnits 同口径）。
      const freightUnits = Math.round(Number(order.freightCents || 0) * 100);
      if (barterMerchantId) assertBarterAccelFeeReady(store, barterMerchantId, Math.max(0, policyUnits - freightUnits), '付款');
    }
    // 记账口径按**订单所属专区**取名字，不再从 policy.model 反推：
    // 易货订单的 model 与自营专区相同（consumption-voucher-wechat-v1），
    // 用 model 判断会把易货付款写成「自营专区抵扣券付款」。
    const label = order.purchaseArea ? areaLabel(order.purchaseArea) : ([discoverModel, discoverCashModel].includes(policy.model) ? '好物优选' : '自营专区');
    // 100% 券的专区（易货）不写「100%」，会员看到的是「易货专区抵扣券付款」
    const percentText = Number(policy.electronicPercent) === 100 ? '' : policy.electronicPercent + '%';
    // 抵扣券按板块从对应券桶扣：易货专区走易货专用桶（商家会员两桶合计），其它板块只动通用桶。
    // 实际扣款桶要记进支付凭证，退款才能原路回补 —— 否则退一笔易货款会把易货专用券洗成通用券。
    const voucherPosting = split.electronicUnits
      ? postAccountExact(store, memberId, 'currency_cny', -split.electronicUnits, 'consumption_pay', id, label + percentText + '抵扣券付款', actor, id, { area: order.purchaseArea || '' })
      : null;
    // 消费券支付：按可用余额抵扣余款，不足部分继续走现金（混合支付），绝不透支。
    const voucherUnits = split.voucherUnits;
    // 特惠套餐的消费券按本次实际分摊扣（可能是配比额度，也可能是余额上限），
    // 与会员自选的 voucherUnits 分开记账，退款各回各的科目。
    const consumptionUnits = split.consumptionUnits;
    if (consumptionUnits) postAccountExact(store, memberId, 'currency_xfq', -consumptionUnits, 'consumption_pay', id, label + '消费券付款 ' + formatAccount(consumptionUnits / 10000), actor);
    if (voucherUnits) postAccountExact(store, memberId, 'currency_xfq', -voucherUnits, 'consumption_pay', id, label + '消费券付款 ' + formatAccount(voucherUnits / 10000), actor);
    order.paymentMethod = method; order.voucherUnits = voucherUnits; order.consumptionUnits = consumptionUnits;
    order.state = 'shipping'; order.paymentAt = new Date().toISOString();
    // 凭证必须记「本次实际分摊后的策略」：自营专区 / 好物优选券不足时会部分抵扣，
    // 实扣券额小于冻结比例；写快照比例会让退款多退、核销对不上账。
    const applied = split.policy || policy;
    order.consumptionPayment = { ...applied, voucherUnits, consumptionUnits, method, tradeNo: order.paymentTradeNo, paidAt: order.paymentAt, source: 'platform-accounts', ...(voucherPosting?.bucketUnits ? { bucketUnits: voucherPosting.bucketUnits } : {}) };
    // 实际分摊单存一份：报表与对账要看「真的扣了多少券」，不能只看冻结比例。
    // 冻结策略 paymentPolicy 保持不动（结算不回写快照），实际值另放 appliedPolicy。
    order.appliedPolicy = { ...applied, voucherUnits, consumptionUnits, cashCents: (Number(order.totalCents || 0) - Math.round((applied.electronicUnits + consumptionUnits + voucherUnits) / 100)) };
    ensurePickupCode(store, order);
    // 旅游券权益包不在付款时发放：2026-12-08 起统一改为履约确认（核销 / 签收）后生成，
    // 见 pickup.mjs 的 redeemPickupOrder 与 domain.mjs 的 receive 分支。
    // 同一订单可能先走过微信预下单（券被冻结），这里改走内部记账并已实扣，
    // 冻结必须转成已消费 —— 否则这笔券要到超时清理才放得出来。
    consumeVouchers(store, id);
    // consumptionUnits 必须一起落账：特惠套餐的消费券是「能抵多少抵多少」，
    // applied.electronicUnits 里没有它，只写 voucherUnits 会让对账单看不出这一单用了消费券。
    store.put('ledger', store.id('ledger-'), { name: label + '账户支付', orderId: id, amount: order.total, type: 'goods', paymentSource: 'platform-accounts', electronicUnits: applied.electronicUnits, walletUnits: applied.walletUnits, consumptionUnits, voucherUnits });
    // 付款成功不发积分与抵扣券：2026-11-24 起改为履约确认（自提核销 / 配送签收）后发放，
    // 见 pickup.mjs 的 redeemPickupOrder 与 domain.mjs 的 receive 分支。
    store.audit(memberId, label + '账户支付', id);
    return store.saveOrder(order);
  });
}
/**
 * 退款时回补账户（抵扣券 / 消费券）。在 refundAction 的事务内调用，只处理券，不碰现金。
 *
 * 现金部分有两条出路，必须分清：
 *   - 渠道实收单（receipt.source === 'wechat-pay'）：现金已由原路退回，
 *     这里只回补券。以前这里一律报「现金退款渠道尚未开通」，导致
 *     「钱在渠道侧退了、本地订单还挂着」的钱货两空。
 *   - 平台账户记账单（source === 'platform-accounts'）：现金从未经过微信，
 *     若真有现金部分说明是本地调试记账，仍拒绝并提示人工处理。
 *
 * 券按**实扣**回补：微信落账时券可能因余额不足只扣了一部分（shortfall），
 * 回补时以 receipt 实际扣掉的为准，不多退一分。
 */
// Called inside refundAction's transaction; use frozen receipt amounts.
/** 退款回补分摊：优先按付款时的实际扣款桶，老凭证（无 bucketUnits）落回通用桶 */
function refundBuckets(receipt) {
  const units = Number(receipt.electronicUnits || 0);
  const recorded = receipt.bucketUnits;
  if (recorded) {
    const barter = Math.abs(Number(recorded.barter || 0)), general = Math.abs(Number(recorded.general || 0));
    if (barter + general === units) return { barter, general };
  }
  return { barter: 0, general: units };
}
export function refundConsumptionPayment(store, order, actor) {
  const receipt = order.consumptionPayment;
  if (!receipt || receipt.returnedAt) return;
  const viaWechat = receipt.source === 'wechat-pay' || order.wechatPayment?.source === 'wechat-pay';
  const policy = frozenAccountPolicy(order.totalCents, order.paymentPolicy);
  // 凭证校验口径（2026-12-07 改）：不再逐项与冻结快照比对。
  // 自营专区 / 好物优选允许「券不足时按可用余额部分抵扣、差额转现金」，
  // 实扣券额天然小于快照，逐项相等会把每一笔部分抵扣的单卡死在退款环节。
  // 现在只认两件事：三项之和恒等于订单总额；各券都不超过冻结上限（不能多退）。
  const totalUnits = Number(order.totalCents || 0) * 100;
  const receiptElectronic = Number(receipt.electronicUnits || 0);
  const receiptVoucher = Number(receipt.voucherUnits || 0);
  const receiptConsumption = Number(receipt.consumptionUnits || 0);
  const receiptCash = Number(receipt.cashCents || 0);
  if (policy.model !== receipt.model) fail('原支付凭证与订单支付策略不一致', 409);
  if (!Number.isSafeInteger(receiptCash) || receiptCash < 0) fail('原支付凭证金额不一致', 409);
  // 预下单快照里的现金额是实际收款额，必须与凭证一致（防篡改）
  if (order.wechatPaySnapshot && Number(order.wechatPaySnapshot.cashCents) !== receiptCash) fail('原支付凭证与预下单金额不一致', 409);
  // 回调时券可能因余额被别的单花掉而只扣了一部分（shortfall 已单独审计跟进）：
  // 那部分既没进券也没进现金，等式要把它算进来，否则这类单永远退不了款。
  const shortfall = order.voucherShortfall || {};
  const shortfallUnits = Number(shortfall.electronicUnits || 0) + Number(shortfall.voucherUnits || 0) + Number(shortfall.consumptionUnits || 0);
  // 历史「余额 + 抵扣券」模型没有 cashCents，那一半记在 walletUnits 上，等式必须一起算。
  //
  // cashCents 在两种凭证里语义不同，必须分别认：
  //   · 渠道实收（wechat-pay）：cashCents 是**真实到账金额**，消费券抵掉的部分不在这里面
  //     → 等式要加 voucherUnits；
  //   · 本地记账（platform-accounts）：cashCents 是**券抵前的余款**，消费券从这个余款里抵掉
  //     → 再加 voucherUnits 就把同一笔算两遍。
  // 两种都不成立才判定凭证异常，避免「合法单退不了款」与「多退」两头出错。
  const receiptWallet = Number(receipt.walletUnits || 0);
  if (receiptVoucher > receiptCash * 100) fail('原支付凭证消费券超出余款', 409);
  // 随机立减（1–49 分/笔）是平台让利：渠道实收比订单总额少几分，凭证永远凑不齐「三项之和 = 总额」。
  // 不把它加回等式，每一笔带立减的在线支付单都会在退款时被判「凭证金额不一致」而退不掉。
  const receiptDiscount = viaWechat
    ? Math.max(0, Number(receipt.randomDiscountCents ?? order.wechatPaySnapshot?.randomDiscountCents ?? 0) || 0)
    : Math.max(0, Number(receipt.randomDiscountCents || 0));
  const discountUnits = receiptDiscount * 100;
  const settledBase = receiptElectronic + receiptConsumption + receiptWallet + shortfallUnits;
  const channelPaid = settledBase + receiptCash * 100 + receiptVoucher + discountUnits === totalUnits;
  const localRecorded = settledBase + receiptCash * 100 === totalUnits;
  if (!channelPaid && !localRecorded) fail('原支付凭证金额不一致：三项之和与订单总额不符', 409);
  // 特惠套餐的消费券按「能抵多少抵多少」扣（2026-12-08），可以超过商品配比的 40%，
  // 上限就是订单总额；其余板块仍以冻结策略为上限（不能多退）。
  const consumptionCap = order.purchaseArea === 'gifts' ? totalUnits : Number(policy.consumptionUnits || 0);
  if (receiptElectronic > Number(policy.electronicUnits || 0) || receiptConsumption > consumptionCap) fail('原支付凭证券额超出订单策略', 409);
  if (!viaWechat) {
    // 消费券抵扣过的部分不算实付现金；只有真正付过现金的订单才受退款渠道限制。
    const cashPaidCents = receipt.cashCents - (receipt.voucherUnits || 0) / 100;
    if (cashPaidCents > 0) fail('本订单现金为本地调试记账、未经过在线支付，须人工处理现金部分后再退款', 503);
  }
  if (receipt.walletUnits) fail('历史余额付款已停用，该订单不支持原路退款', 410);
  // 按付款时实际扣的桶原路回补：凭证里有 bucketUnits 就用它，老凭证（分桶之前）落回通用桶。
  if (receipt.electronicUnits) postAccountExact(store, order.memberId, 'currency_cny', receipt.electronicUnits, 'consumption_refund', order.id, '商城订单退款回原抵扣券账户', actor, order.id, { buckets: refundBuckets(receipt) });
  if (receipt.voucherUnits) postAccountExact(store, order.memberId, 'currency_xfq', receipt.voucherUnits, 'consumption_refund', order.id, '商城订单退款回原消费券账户', actor);
  // 特惠套餐按商品配比固定扣的消费券，退款原路回补（与上面会员自选的部分互不重叠）。
  if (receipt.consumptionUnits) postAccountExact(store, order.memberId, 'currency_xfq', receipt.consumptionUnits, 'consumption_refund', order.id, '套餐消费券退款回原消费券账户', actor);
  receipt.returnedAt = new Date().toISOString();
}
