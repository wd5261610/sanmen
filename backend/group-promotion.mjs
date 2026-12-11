import { fail } from './domain.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { specialPackageIds, isSpecialPackageItem as packageItem, hasSpecialPackagePayment } from './special-package.mjs';
import { directLoserExchangeRule, cashDirectLoserExchangeRule } from './group-referral-exchange.mjs';

// The user's later written rules supersede the initial notice.
export const currentPromotionModel = 'consumer-promotion-v3';
/** 当前启用模型：40% 抵扣券 + 60% 现金（现金只走随行付，不接微信直连，不再扣消费券）。 */
export const cashPromotionModel = 'consumer-promotion-cash-v4';
export const promotionTerms = Object.freeze({ model: currentPromotionModel, need: 10, winnerCount: 1,
  electronicBps: 4000, consumptionBps: 6000, cashBps: 0, walletBps: 0, loserReturnBps: 100, leaderBps: 600,
  pointsMultiple: 3, scale: accountScale, customerScope: 'direct', returnDays: 0 });
// v4 只把「消费券」那 60% 换成现金，其余口径（1 单中奖、未中奖退本金与 1% 奖励、团长 6%）不变。
export const cashPromotionTerms = Object.freeze({ ...promotionTerms, model: cashPromotionModel, consumptionBps: 0, cashBps: 6000 });
// 旧拼团 v2（抵扣券 + 会员余额）已下架：不能再上架新的 v2 活动，历史 v2 活动按原规则结清。
const legacyPromotionModel = 'consumer-promotion-v2';
const legacyTerms = { ...promotionTerms, model: legacyPromotionModel, consumptionBps: 0, walletBps: 0, returnDays: 7 };
export const leaderTiers = Object.freeze([
  { level: 'V1', performance: 30000, price: 99 }, { level: 'V2', performance: 100000, price: 199 },
  { level: 'V3', performance: 300000, price: 399 }, { level: 'V4', performance: 1000000, price: 899 },
  { level: 'V5', performance: 3000000, price: 1599 }, { level: 'V6', performance: 10000000, price: 3999 },
  { level: 'V7', performance: 30000000, price: 9999 }
]);
export const isPromotion = policy => [currentPromotionModel, cashPromotionModel, legacyPromotionModel].includes(policy?.model);
/** v3：40% 抵扣券 + 60% 消费券（历史模型，存量团仍按此结清） */
export const isCurrentPromotion = policy => policy?.model === currentPromotionModel;
/** v4：40% 抵扣券 + 60% 现金（当前模型，现金由支付渠道实收） */
export const isCashPromotion = policy => policy?.model === cashPromotionModel;
/** v3 与 v4 都按「平台周期兑换消费积分」结算，凡属新版待遇的判断都用这个，避免漏掉 v4 */
export const isActivePromotion = policy => isCurrentPromotion(policy) || isCashPromotion(policy);
// Confirmed package list: legacy gifts classifications do not grant eligibility.
export { specialPackageIds };
const isSpecialPackageItem = item => packageItem(item) && item.quantity >= 1;
function amount(value) { if (!Number.isSafeInteger(value) || value < 1 || value > 1000000000000) fail('订单金额须为有效账户单位'); return value; }
// v3：40% 抵扣券 + 60% 消费券；v4：40% 抵扣券 + 60% 现金；v2：历史余额模型。
export function promotionPayment(totalCents, policy = promotionTerms) {
  if (!Number.isSafeInteger(totalCents) || totalCents < 1 || totalCents > 10000000000) fail('订单金额须为有效整数分');
  const totalUnits = totalCents * 100;
  if (isCashPromotion(policy)) {
    // 现金按分向下取整、余数全部计入抵扣券：两项之和恒等于订单金额，
    // 不会出现「券 39.60 + 现金 59.41 = 99.01」之外的碎分短差（见 validPromotionPayment 的恒等式校验）。
    const cashCents = Math.floor(totalCents * 6000 / 10000);
    return { model: policy.model, totalUnits, electronicUnits: totalUnits - cashCents * 100, consumptionUnits: 0, cashCents, walletUnits: 0, scale: accountScale };
  }
  return { model: policy.model, totalUnits, electronicUnits: totalUnits * 4 / 10, consumptionUnits: totalUnits * 6 / 10, cashCents: 0, walletUnits: 0, scale: accountScale };
}
export function validPromotionPayment(payment) {
  if (!payment || typeof payment !== 'object') fail('缺少已记录的支付拆分');
  const total = amount(payment.totalUnits);
  if (payment.model && !isPromotion(payment)) fail('无效拼团付款版本', 409);
  if (total % 100 || payment.scale !== accountScale) fail('支付拆分精度不符合账户规则', 409);
  if (isCashPromotion(payment)) {
    // 现金单的核心不变量：抵扣券（万分单位）+ 现金（分 × 100）= 订单总额。
    // 任何一分钱对不上都拒绝结账——这是直接收钱、还要原路退款的单子。
    if (!Number.isSafeInteger(payment.cashCents) || payment.cashCents < 0) fail('缺少现金实收金额', 409);
    if (payment.consumptionUnits !== 0) fail('现金拼团不得再扣消费券', 409);
    if (payment.electronicUnits + payment.cashCents * 100 !== total) fail('抵扣券与现金之和必须等于订单金额', 409);
    return payment;
  }
  if (payment.electronicUnits !== total * 4 / 10 || payment.consumptionUnits !== total * 6 / 10) fail('支付拆分不符合已冻结的40/60规则', 409);
  return payment;
}
export function promotionPrincipals(payment) {
  validPromotionPayment(payment);
  // 现金部分不是账户余额，不进 promotionPrincipals——否则退款时会往账户里凭空记一笔「现金」。
  if (isCashPromotion(payment)) return [['currency_cny', payment.electronicUnits]];
  return [['currency_cny', payment.electronicUnits], ['currency_xfq', payment.consumptionUnits]];
}
/** 需要原路退回的现金（分）；v3 及更早为 0 */
export function promotionCashCents(payment) {
  validPromotionPayment(payment);
  return isCashPromotion(payment) ? payment.cashCents : 0;
}
/**
 * 拼团订单冻结的支付策略。
 *
 * 形状与 consumption-checkout.paymentSplit / paymentView 完全一致，
 * 这样收银台、预下单、回调落账三处共用同一份金额拆分，
 * 不会出现「界面显示抵扣券 39.60 + 现金 59.40、渠道却按全额收款」的资损。
 */
export function promotionCashPolicy(totalCents, policy = cashPromotionTerms) {
  const pay = promotionPayment(totalCents, policy);
  return { model: pay.model, area: 'group', totalUnits: pay.totalUnits, electronicUnits: pay.electronicUnits, walletUnits: 0, consumptionUnits: 0, cashCents: pay.cashCents, electronicPercent: 40, cashPercent: 60, scale: pay.scale };
}
export function promotionLoserCredits(payment) {
  validPromotionPayment(payment);
  // 2026-11-26 用户定的现金版口径：未中奖只发 1 笔「本单金额 1% 的消费券」。
  // 99 元团 → 9900 分 × 1% = 0.99 消费券，进消费券账户；不再按支付账户各发 1%，
  // 现金部分也不发「1% 现金」（平台为一笔已退的钱额外掏钱）。
  if (isCashPromotion(payment)) {
    const units = Math.floor(payment.totalUnits / 100);
    return [{ currency: 'currency_xfq', principalUnits: 0, rewardUnits: units, units }];
  }
  // v3 及更早：本金与 1% 奖励都发回原支付账户（券 + 消费券）。
  return promotionPrincipals(payment).map(([currency, principalUnits]) => ({ currency, principalUnits, rewardUnits: Math.floor(principalUnits / 100), units: principalUnits + Math.floor(principalUnits / 100) }));
}
// Winner consumption points basis: v3 按消费券部分、v4 按现金部分，v2 按整单金额。
export function promotionPoints(payment, basis) {
  validPromotionPayment(payment);
  if (basis !== 'total') fail('中奖消费积分须按本单抵扣后的支付部分3倍计算', 409);
  // 2026-10-31 用户确认：新规则只按本单「消费券支付部分」的 3 倍计消费积分（99 档 59.4 × 3 = 178.2）。
  // 2026-11-26 改现金支付：同一基数换成「现金实收部分」，即 59.4 元现金 × 3，数值不变。
  const base = isCashPromotion(payment) ? payment.cashCents * 100 : isCurrentPromotion(payment) ? payment.consumptionUnits : payment.totalUnits;
  const units = base * 3;
  if (!Number.isSafeInteger(units) || units > 1000000000000) fail('消费积分金额超限', 409);
  return { currency: 'currency_lmt', units, redeemTo: isActivePromotion(payment) ? 'currency_xfq' : 'currency_cny', redeemStatus: isActivePromotion(payment) ? 'platform-cycle' : 'pending-configuration' };
}
export function promotionLeaderCredits(totalUnits) {
  amount(totalUnits); const units = totalUnits * 6 / 100;
  if (!Number.isSafeInteger(units)) fail('团长激励精度超出四位小数');
  return ['currency_cny', 'currency_lmt'].map(currency => ({ currency, units }));
}
// 2026-10-31 用户确认的 v3 团长开团激励：全团「消费券支付部分」合计 × 6%，发放**消费积分**。
// 99 档 10 单：99 × 60% × 10 = 594 元消费券 → 594 × 6% = 35.64 消费积分（记入 currency_lmt）。
// 不再发放消费券 / 抵扣券，也不是按单笔计算。
export function promotionLeaderPoints(totalConsumptionUnits) {
  amount(totalConsumptionUnits); const units = totalConsumptionUnits * 6 / 100;
  if (!Number.isSafeInteger(units)) fail('团长激励精度超出四位小数');
  return [{ currency: 'currency_lmt', units }];
}
// 新团按全团「抵扣后的支付部分」合计 6% 消费积分：v3 取消费券合计、v4 走另一套（见下）；
// 历史 v2 活动沿用全团订单额双 6% 结清。
export function leaderCredits(groupPolicy, totalConsumptionUnits, totalUnits, totalCashCents = 0, unitPriceCents = 0) {
  if (isCashPromotion(groupPolicy)) return promotionCashLeaderCredits(unitPriceCents);
  return isCurrentPromotion(groupPolicy) ? promotionLeaderPoints(totalConsumptionUnits) : promotionLeaderCredits(totalUnits);
}
// 2026-11-26 用户定的现金版团长开团激励：按**团商品单笔售价**的 5% 一次性发给团长，
// 其中 60% 进消费券、40% 进抵扣券（99 档：99 × 5% = 4.95 → 消费券 2.97 + 抵扣券 1.98）。
// 不再按全团 10 单合计、也不再发「消费积分」——团长拿到的是能直接花的券。
export function promotionCashLeaderCredits(unitPriceCents) {
  const priceCents = Math.round(Number(unitPriceCents || 0));
  if (!Number.isSafeInteger(priceCents) || priceCents <= 0) fail('团长激励单价无效', 409);
  const total = priceCents * 5; // 分 × 100（万分单位）× 5% = 分 × 5
  if (!Number.isSafeInteger(total) || total > 1000000000000) fail('团长激励金额超限', 409);
  const voucherUnits = Math.floor(total * 6000 / 10000);
  // 余数归抵扣券：两项之和恒等于 5%，不会出现「2.97 + 1.97 = 4.94」的短差。
  return [{ currency: 'currency_xfq', units: voucherUnits }, { currency: 'currency_cny', units: total - voucherUnits }];
}
// 开团资格只看本人直推业绩：不再要求先购买套餐，任何"缴费换资格"的门槛都未保留。
export function leaderLevel(performance) {
  const units = accountUnits(performance), eligible = leaderTiers.filter(t => units >= accountUnits(t.performance));
  return { level: eligible.at(-1)?.level || '', prices: eligible.map(t => t.price) };
}
export function leaderEligibility(store, memberId) {
  const member = store.get('members', memberId);
  if (!member || member.status !== 'normal') fail('团长会员不可用', 409);
  // Only classified order snapshots count; changing product categories later
  // cannot rewrite performance. Legacy/unclassified orders need explicit review.
  const valid = o => o.source !== 'synthetic' && ['shipping', 'receiving', 'commenting', 'completed'].includes(o.state) && !store.all('refunds').some(r => r.orderId === o.id && ['pending', 'refunding'].includes(r.status)) && (!o.items.some(isSpecialPackageItem) || hasSpecialPackagePayment(o));
  const customers = store.all('members').filter(m => m.inviterId === memberId && m.status === 'normal' && m.tenantId === member.tenantId).map(m => m.id);
  const performanceItems = o => o.purchaseArea === 'savings' ? o.items : o.purchaseArea === 'gifts' ? o.items.filter(isSpecialPackageItem) : [];
  const orders = store.orders().filter(o => customers.includes(o.memberId) && valid(o) && performanceItems(o).length);
  const performanceCents = orders.reduce((n, o) => n + performanceItems(o).reduce((sum, i) => sum + i.subtotalCents, 0), 0);
  return { ...leaderLevel(performanceCents / 100), performance: performanceCents / 100, scope: 'direct', orderIds: orders.map(o => o.id), validity: 'paid-not-refunded', unclassifiedExcluded: true };
}
export function validatePromotionActivity(activity, options = {}) {
  const missing = [];
  const cash = activity.ruleModel === cashPromotionModel;
  const current = activity.ruleModel !== legacyPromotionModel;
  // 下架不等于赖账：历史 v2 活动沿用原规则结清，但不能再新建 v2 活动。
  if (!current && !options.legacy) fail('旧拼团规则已下架，只保留10单抵扣券与现金/消费券促销', 410);
  if (activity.nums !== 10 || activity.winnerCount !== 1 || activity.automaticDraw !== 'full') fail('促销拼团固定10单、1中奖、满团开奖');
  if (!['total', 'wallet'].includes(activity.pointsBasis)) missing.push('3倍消费积分基数');
  // v4 的基数只能是「现金支付部分」；v3 是「消费券支付部分」，两者在库里都记作 total。
  if (current && activity.pointsBasis !== 'total') missing.push(cash ? '现金支付部分3倍消费积分' : '消费券部分3倍消费积分');
  // 2026-11-01：推荐权益开关名副其实 —— direct = 开启「未中奖直推即时兑换」（未中奖订单额 0.1%，
  // 从推荐人可用消费积分扣减、等额发消费券）；off = 不发放任何推荐权益。
  // 旧式「抵扣券/余额各 10% 推荐奖励」已随余额停用一并移除，两个入账账户字段仅用于保留历史数据。
  if (!['off', 'direct'].includes(activity.referralMode)) missing.push('推荐权益规则');
  for (const key of ['startAt', 'endAt']) if (!activity[key] || !/(Z|[+-]\d{2}:\d{2})$/.test(activity[key]) || !Number.isFinite(Date.parse(activity[key]))) missing.push('带时区的活动' + (key === 'startAt' ? '开始' : '结束') + '时间');
  if (activity.startAt && activity.endAt && Date.parse(activity.endAt) <= Date.parse(activity.startAt)) fail('活动结束时间须晚于开始时间');
  if (activity.state === 'normal' && missing.length) fail('促销规则未配置完整：' + missing.join('、'), 409);
  return { ...(cash ? cashPromotionTerms : current ? promotionTerms : legacyTerms), ...(current ? { directLoserExchange: { ...(cash ? cashDirectLoserExchangeRule : directLoserExchangeRule) } } : {}), trigger: 'full', days: activity.days, activityVersion: activity.version, pointsBasis: activity.pointsBasis, referralMode: activity.referralMode,
    referralWalletCurrency: activity.referralWalletCurrency, referralElectronicCurrency: activity.referralElectronicCurrency,
    startsAt: activity.startAt, endsAt: activity.endAt, configurationMissing: missing, redemption: { status: current ? 'platform-cycle' : 'pending-configuration', to: current ? 'currency_xfq' : 'currency_cny' } };
}
