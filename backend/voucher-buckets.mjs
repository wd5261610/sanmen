/**
 * 抵扣券分桶：易货专用券 / 通用券（2026-11-29 v1）
 *
 * 规则（负责人定稿）：
 *   - 普通会员在易货专区只能花「抵扣券账户的 50%」，另外 50% 只能在好物优选、门店、拼团等板块花；
 *   - 商家会员（memberType=merchant，沿用 member-types.mjs 的判定）在易货专区可以花全部抵扣券。
 *
 * 落地方式：入账时就把一笔券拆成两个子账户，而不是下单时按比例临时算。
 *   普通会员入账 units → 易货专用 floor(units/2) + 通用 units-floor(units/2)；
 *   商家会员入账 units → 全部进通用（因为通用券在易货专区对商家会员是放开的）。
 *   这样「连下多单把余额刷成 0」也绕不过 50%，因为易货专用桶本来就只有一半。
 *
 * 三条硬约束：
 *   1. 两个桶之和必须恒等于 members.electronic（总额）。记账只在 postAccountExact 里改，
 *      任何业务代码都不要直接写 electronicBarter / electronicGeneral；
 *   2. 易货专用桶**只能用于易货专区**，通用桶**不能**给普通会员在易货专区用；
 *   3. 退款必须按原扣款桶回补（见 postAccountExact 的 options.buckets），
 *      否则退一笔易货款会把易货专用券洗成通用券。
 *
 * 为什么不按「当前余额 × 50%」算：余额花掉一半后，剩下一半的 50% 又能花，
 * 连下三单就能花掉 87.5%，等于没有限制。入账拆分才真正锁住「一半去别的板块」。
 */
import { accountScale } from './account-amount.mjs';
import { isMerchantMember, memberTypeOf, barterShareBps, voucherBucketsFor } from './member-types.mjs';
import { heldUnits } from './voucher-reservation.mjs';

/** 普通会员入账进易货专用桶的比例（50%）；口径与入账拆分共用 member-types 的同一份定义 */
export { barterShareBps };
export const bucketKeys = ['barter', 'general'];
export const bucketFields = { barter: 'electronicBarter', general: 'electronicGeneral' };
export const bucketLabels = { barter: '易货专用券', general: '通用抵扣券' };

const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
const unitsOf = value => Math.round(Number(value || 0) * accountScale);

/** 元 → 展示文本，保留两位起（账户四位小数，只在需要时显示后两位以外的部分） */
export const bucketYuan = units => Number((units / accountScale).toFixed(4)).toFixed(2);

/**
 * 读会员的两个桶（单位：万分之一元）。
 *
 * 老数据兜底：两个字段都没有、但 electronic 有余额时，按与迁移脚本同一套规则现算
 * （普通会员 50/50、商家会员全通用），只读不写库。这样迁移前后口径一致，
 * 不会出现「库还没迁完，易货专区忽然一分券都不能用」的窗口。
 */
export function bucketsOf(member) {
  const barter = unitsOf(member?.electronicBarter);
  const general = unitsOf(member?.electronicGeneral);
  if (!barter && !general) {
    const total = unitsOf(member?.electronic);
    if (total > 0) {
      const split = voucherBucketsFor(memberTypeOf(member), total);
      return { barter: split.barter, general: split.general, total };
    }
    return { barter: 0, general: 0, total: 0 };
  }
  return { barter, general, total: barter + general };
}

/** 该会员在某个板块最多能动用多少券：易货看身份，其它板块一律只认通用桶 */
export function availableUnits(member, area) {
  const buckets = bucketsOf(member);
  if (area !== 'barter') return buckets.general;
  return isMerchantMember(member) ? buckets.total : buckets.barter;
}

/** 扣掉其它待支付订单冻结后的可动用额度（冻结是按总额记的，这里对可动用额度做保守扣减） */
export function spendableUnitsFor(store, memberId, area, excludeOrderId = '') {
  const member = store.get('members', memberId) || {};
  const available = availableUnits(member, area);
  return Math.max(0, available - heldUnits(store, memberId, 'currency_cny', excludeOrderId));
}

/**
 * 记账时以「抵扣券总额」为准对齐两个桶。
 *
 * 后台调整、种子数据、历史导入都可能直接写 members.electronic 而绕过本模块，
 * 于是桶之和与总额就会漂移。这里在每次记账前按身份重新拆分一次（只参与本次计算，
 * 结果随记账一起落盘），既不会把账写错，也不会因为别人写了一次字段就永久卡死。
 */
export function reconcileBuckets(member) {
  const buckets = bucketsOf(member);
  const total = unitsOf(member?.electronic);
  if (buckets.total === total) return buckets;
  const split = voucherBucketsFor(memberTypeOf(member), total);
  return { barter: split.barter, general: split.general, total: Math.max(0, total) };
}

/** 入账拆分：普通会员 50/50，商家会员全进通用桶 */
export function creditPlan(member, units) {
  if (!Number.isSafeInteger(units) || units < 0) fail('入账金额无效');
  return voucherBucketsFor(memberTypeOf(member), units);
}

/** 冲正/追回：按入账时的同一比例反扣（商家全扣通用，普通 50/50），避免扣不出钱 */
export function reversePlan(member, units) {
  const plan = creditPlan(member, units);
  return { barter: -plan.barter, general: -plan.general };
}

/**
 * 出账规划：决定一笔支付从哪个桶扣。
 * 易货专区：商家先扣易货专用、再扣通用；普通会员只认易货专用。
 * 其它板块：只认通用桶。
 */
export function debitPlan(member, area, units) {
  if (!Number.isSafeInteger(units) || units <= 0) fail('出账金额无效');
  const buckets = bucketsOf(member);
  const merchant = isMerchantMember(member);
  if (area === 'barter') {
    if (merchant) {
      if (units > buckets.total) fail('抵扣券不足：易货专区可用 ' + bucketYuan(buckets.total) + ' 元，本单需 ' + bucketYuan(units) + ' 元', 409);
      const fromBarter = Math.min(buckets.barter, units);
      return { barter: fromBarter ? -fromBarter : 0, general: -(units - fromBarter) };
    }
    if (units > buckets.barter) {
      // 余额够、但一半被锁在非易货板块：这条提示必须说清楚去哪儿花，否则会员会以为券丢了
      if (units <= buckets.total) {
        fail('易货专区只能用抵扣券账户的 50%（易货专用券 ' + bucketYuan(buckets.barter) + ' 元），其余 ' + bucketYuan(buckets.total - buckets.barter) + ' 元是通用券，请在好物优选、门店等板块使用', 409);
      }
      fail('易货专用券不足：本单需 ' + bucketYuan(units) + ' 元，当前可用 ' + bucketYuan(buckets.barter) + ' 元', 409);
    }
    return { barter: -units, general: 0 };
  }
  if (units > buckets.general) {
    if (units <= buckets.total) {
      fail('通用抵扣券不足（易货专用券 ' + bucketYuan(buckets.barter) + ' 元只能在易货专区使用）：本单需 ' + bucketYuan(units) + ' 元，通用券可用 ' + bucketYuan(buckets.general) + ' 元', 409);
    }
    fail('通用抵扣券不足：本单需 ' + bucketYuan(units) + ' 元，当前可用 ' + bucketYuan(buckets.general) + ' 元', 409);
  }
  return { barter: 0, general: -units };
}

/** 记账入口用：把「入账 / 出账 / 指定分摊」统一成一份桶分摊 */
export function postingPlan(member, deltaUnits, options = {}) {
  if (options.buckets) {
    const barter = Number(options.buckets.barter || 0);
    const general = Number(options.buckets.general || 0);
    if (!Number.isSafeInteger(barter) || !Number.isSafeInteger(general) || barter + general !== deltaUnits) {
      fail('券桶分摊与记账金额不一致', 409);
    }
    return { barter, general };
  }
  if (deltaUnits >= 0) return creditPlan(member, deltaUnits);
  return debitPlan(member, options.area === 'barter' ? 'barter' : 'general', -deltaUnits);
}

/**
 * 按「赠送时的原始分桶凭证」原路回冲（2026-12-04）。
 *
 * 为什么不能一律用 takeBuckets：套餐单退款时，会员花的是通用桶、赠送时入的却是 50/50，
 * 冲回若先扣易货桶，等于把易货专用券洗成了通用券 —— 与分桶规则的初衷正好相反。
 * 赠送流水里本来就记了 bucketUnits，照它按比例反扣即可。
 *
 * granted 为入账分录的 {barter, general}（正数）。某桶余额不足时由另一桶补足，
 * 保证「实际可扣额」最大化；缺的部分由调用方记 outstanding。
 */
export function reverseByGrantPlan(member, units, granted) {
  if (!Number.isSafeInteger(units) || units <= 0) fail('追回金额无效');
  const buckets = bucketsOf(member);
  const grantBarter = Math.max(0, Number(granted?.barter || 0));
  const grantGeneral = Math.max(0, Number(granted?.general || 0));
  const grantTotal = grantBarter + grantGeneral;
  let wantBarter, wantGeneral;
  if (grantTotal > 0) {
    wantBarter = Math.round(units * grantBarter / grantTotal);
    wantGeneral = units - wantBarter;
  } else {
    // 老数据没有分桶凭证：退回「先扣易货桶」的旧口径
    wantBarter = Math.min(buckets.barter, units);
    wantGeneral = units - wantBarter;
  }
  let barter = Math.min(wantBarter, Math.max(0, buckets.barter));
  let general = Math.min(wantGeneral, Math.max(0, buckets.general));
  let short = units - barter - general;
  if (short > 0) { const add = Math.min(short, Math.max(0, buckets.barter - barter)); barter += add; short -= add; }
  if (short > 0) { const add = Math.min(short, Math.max(0, buckets.general - general)); general += add; short -= add; }
  return { barter: barter ? -barter : 0, general: general ? -general : 0 };
}

/**
 * 追回：先扣易货专用桶、不够再扣通用桶。
 * 用于「退款冲回 / 违规追缴」这类**没有**原始扣款凭证的场景，
 * 保证不会把某一个桶扣成负数（入账 50/50 的两笔本来就散在两个桶里）。
 * 有凭证的（如订单赠送券）请用 reverseByGrantPlan，按原比例回冲。
 */
export function takeBuckets(member, units) {
  if (!Number.isSafeInteger(units) || units <= 0) fail('追回金额无效');
  const buckets = bucketsOf(member);
  if (units > buckets.total) fail('券余额不足，无法全额追回', 409);
  const fromBarter = Math.min(buckets.barter, units);
  return { barter: fromBarter ? -fromBarter : 0, general: -(units - fromBarter) };
}

/** 会员端/后台展示用：两桶余额 + 各板块可用额度 */
export function bucketView(member) {
  const buckets = bucketsOf(member);
  const merchant = isMerchantMember(member);
  return {
    memberType: merchant ? 'merchant' : 'normal',
    barterUnits: buckets.barter,
    generalUnits: buckets.general,
    totalUnits: buckets.total,
    barterText: bucketYuan(buckets.barter),
    generalText: bucketYuan(buckets.general),
    totalText: bucketYuan(buckets.total),
    barterAvailableText: bucketYuan(availableUnits(member, 'barter')),
    barterSharePercent: merchant ? 100 : barterShareBps / 100
  };
}

/**
 * 易货专区的「额度提醒」文案（会员端只显示抵扣券总额，这一句负责解释为什么花不满）。
 *
 * 负责人 2026-11-29 定稿：小程序不展示两个桶的数字，只在**消费到达设定值（总额的 50%）**时提醒。
 * 因此这里只产出「说人话」的一句提示，由收银台渲染成提示行；真正的额度校验仍在 debitPlan。
 *
 * 四种情形：
 *   额度已用满（易货专用 0）→ 告诉他剩下多少券、去哪儿花；
 *   本单超出上限但总额够   → 告诉他超出多少、去哪儿花（这是最常见的困惑）；
 *   总额都不够            → 让他减少数量；
 *   本单正好用尽          → 提前告知「付完这笔就不能在易货专区花了」。
 */
export function barterReminder(member, requiredUnits) {
  if (isMerchantMember(member)) return '';
  const buckets = bucketsOf(member);
  const cap = buckets.barter;
  const rest = buckets.total - cap;
  const req = Math.max(0, Math.round(Number(requiredUnits) || 0));
  // 一分券都没有：没有可提醒的额度，交给常规「余额不足」处理
  if (!buckets.total) return '';
  if (!cap) {
    return '易货专区可用额度已用满（抵扣券总额的一半），剩余 ' + bucketYuan(rest) + ' 券请到好物优选、门店等板块使用';
  }
  if (req > cap) {
    if (buckets.total >= req) {
      return '易货专区最多可用抵扣券总额的 50%（' + bucketYuan(cap) + ' 券），本单需 ' + bucketYuan(req) + ' 券，超出 ' + bucketYuan(req - cap) + ' 券；剩余 ' + bucketYuan(rest) + ' 券请到好物优选、门店等板块使用';
    }
    return '本次已到易货专区额度上限（' + bucketYuan(cap) + ' 券），请减少数量，或先到好物优选、门店等板块使用剩余的 ' + bucketYuan(rest) + ' 券';
  }
  if (cap - req <= 0) {
    return '本单付款后易货专区额度（' + bucketYuan(cap) + ' 券）将用尽，剩余 ' + bucketYuan(rest) + ' 券请到好物优选、门店等板块使用';
  }
  return '';
}
