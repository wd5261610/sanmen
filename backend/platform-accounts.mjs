import { fail, cents } from './domain.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { heldUnits } from './voucher-reservation.mjs';
import { accounts } from './account-registry.mjs';
import { ensureRootMember, isRootMember, mirrorRootPosting, rootMemberId, rootMemberName } from './root-account.mjs';
import { postingPlan, reconcileBuckets } from './voucher-buckets.mjs';

// No cash wallet: members never recharge or withdraw. Vouchers and points are platform-only benefits,
// they are issued against real WeChat cash spending and can never be converted back into money.
// 币种定义在 account-registry.mjs（公司总账户也要用同一份），这里原样再导出，老引用不用改。
export { accounts };

/**
 * 邀请赠券锁定额度（2026-12-04）：会员账户里有多少钱是「别人送的 200 赠券」。
 *
 * 规则：新会员收到的邀请赠券**只能消费，不能再转送出去拉新人**。
 * 这不是冻结、也不影响消费 —— 只影响「邀请出资时能拿出多少」（见 invite-gift.mjs）。
 *
 * 维护口径（全部在本文件里做，业务代码不碰这个字段）：
 *   收到赠券（invite_gift_received）→ 锁定 +
 *   消费/追回（其它负数出账）      → 先花赠券，锁定 −（赠券用掉才轮到自有券）
 *   邀请出资（invite_gift_funded）  → 锁定不动：出资校验本来就不许动这部分
 *   退款回补（refundLockTypes）     → 按原扣款里赠券的占比把锁定补回来，
 *                                     否则「赠券下单→退款」就能把只能消费的券洗成可拉新的券
 * 任何时候锁定都不超过账户余额（min(lock, after)），余额被后台直接改小也不会出现负数。
 */
export const inviteLockField = 'inviteLockUnits';
/** 会把券退回来的记账类型：只有这几类才做锁定回补，避免把奖励入账误当成退款 */
export const refundLockTypes = new Set(['consumption_refund', 'offline_refund', 'group-principal']);

/** 退款回补：从该订单原有的扣款分录里，按比例还原「当时花掉的是赠券还是自有券」 */
function refundLockRestore(store, memberId, serviceId, refundUnits) {
  if (!serviceId) return 0;
  let used = 0;
  let paid = 0;
  for (const log of store.all('platformCurrencyLogs')) {
    if (log.user_id !== memberId || log.currency !== 'currency_cny' || log.service_ids !== serviceId) continue;
    if (!(Number(log.units) < 0)) continue;
    // inviteLockUsed 记的是元，paid 是账户单位（万分之一元），这里统一成单位
    used += Math.round(Number(log.inviteLockUsed || 0) * accountScale);
    paid += -Number(log.units);
  }
  if (!(used > 0) || !(paid > 0)) return 0;
  return Math.max(0, Math.min(used, Math.round(refundUnits * used / paid)));
}

/** 算本次记账对锁定额度的影响；返回 null 表示该科目不参与（总账号 / 非抵扣券） */
function nextInviteLock(store, m, root, currencyKey, type, serviceId, deltaUnits, afterUnits) {
  if (root || currencyKey !== 'currency_cny') return null;
  const scale = accountScale;
  const before = Math.max(0, Math.round(Number(m[inviteLockField] || 0) * scale));
  let used = 0;
  let restored = 0;
  let next = before;
  if (type === 'invite_gift_received') {
    next = before + deltaUnits;
  } else if (deltaUnits < 0) {
    // 邀请出资不动锁定；其它出账先花赠券
    if (type !== 'invite_gift_funded') {
      used = Math.min(before, -deltaUnits);
      next = before - used;
    }
  } else if (refundLockTypes.has(type)) {
    restored = refundLockRestore(store, m.id, serviceId, deltaUnits);
    next = before + restored;
  }
  const capped = Math.max(0, Math.min(next, Math.max(0, afterUnits)));
  return { before, after: capped, used, restored };
}

// Call only inside the business transaction: balance and immutable log commit together.
export function postAccount(store, memberId, currencyKey, delta, type, serviceId, note, actor) {
  if (!Number.isSafeInteger(delta)) fail('账户变更须为整数分');
  return postAccountExact(store, memberId, currencyKey, delta * 100, type, serviceId, note, actor);
}
/**
 * 账户入账/出账的唯一出口（第五参数起的用法见下）。
 *
 * @param excludeOrderId 本次操作可以动用哪张订单自己的冻结额。
 *   默认就是 serviceId —— 付款类调用的 serviceId 恒为订单号，
 *   于是「这笔钱本来就是为它冻结的」可以正常扣（回调扣券、补救），
 *   而「别人已经占住的券」一律不许碰。详见 voucher-reservation.mjs。
 * @param options 抵扣券分桶（见 voucher-buckets.mjs）：
 *   - { area: 'barter' } 易货专区出账，按会员身份选桶；
 *   - { area: 'benefits' } 其它板块出账，只认通用桶；
 *   - { buckets: { barter, general } } 指定分摊（退款按原路回补时必须用这个）。
 *   入账不传即按身份自动拆分：普通会员 50/50，商家会员全进通用桶。
 */
export function postAccountExact(store, memberId, currencyKey, deltaUnits, type, serviceId, note, actor, excludeOrderId = serviceId, options = {}) {
  const def = accounts[currencyKey];
  if (!def) fail('无效账户类型');
  // 总账号可能还没建（全新库上第一次发券就是从它出资），这里按需建出来
  if (memberId === rootMemberId) ensureRootMember(store);
  const m = store.get('members', memberId);
  if (!m) fail('会员不存在');
  // 总账号是发行方，余额天然为负：它不被任何订单冻结，也不允许出现正数。
  // 正数意味着平台凭空多出了权益（发出量小于持有量），必须当场拒绝而不是记下去。
  const root = isRootMember(m);
  // 总账号余额是负数，accountUnits 只认非负，这里统一手算
  const before = Math.round(Number(m[def[0]] || 0) * accountScale), after = before + deltaUnits;
  if (root && after > 0) fail('总账号余额不能为正：没有发出任何权益时余额应为 0', 409);
  if (!root && currencyKey === 'currency_lmt' && deltaUnits < 0) {
    const reserved = store.all('groupVoucherRounds').filter(r => r.status === 'pending').flatMap(r => r.allocations || []).filter(a => a.memberId === memberId).reduce((n, a) => n + a.units, 0);
    if (after < reserved) fail('消费积分已预留给待发消费券，不能透支', 409);
  }
  // 券户出账不得吃掉「其它待支付订单」已冻结的额度。
  // 少了这道闸，门店付款、拼团付款等业务可以把优选订单预留好的券扣走，
  // 等到微信回调按快照扣券时余额已经不够 —— 平台少收了钱、券也没扣到。
  if (!root && deltaUnits < 0 && (currencyKey === 'currency_cny' || currencyKey === 'currency_xfq')) {
    const frozen = heldUnits(store, memberId, currencyKey, excludeOrderId);
    // 只有「余额还够、但被别人占住了」才是冻结冲突。
    // after < 0 是会员自己余额不足，必须给出余额不足的提示：
    // 把这两种情况混成一句话，会员会拿着不存在的订单去取消，永远解决不了。
    if (after >= 0 && after < frozen) fail('券已被其它待支付订单占用：请到「我的订单」取消那张未付款的订单后重试；若已付款，系统会在几分钟内自动解封', 409);
  }
  if (!Number.isSafeInteger(deltaUnits) || !Number.isSafeInteger(after) || (!root && (after < 0 || after > 1000000000000)) || (root && after < -1000000000000)) fail(root ? '总账号余额超出范围' : '账户余额不足或金额超限', 409);
  // 抵扣券分桶：只有会员的 currency_cny 需要分（总账号是发行方，只有一个总账）。
  // 入账按身份拆 50/50 或全通用；出账按板块选桶；退款用 options.buckets 原路回补。
  const plan = currencyKey === 'currency_cny' && !root ? postingPlan(m, deltaUnits, options) : null;
  const buckets = plan ? reconcileBuckets(m) : null;
  const patch = plan ? { electronicBarter: (buckets.barter + plan.barter) / accountScale, electronicGeneral: (buckets.general + plan.general) / accountScale } : {};
  if (plan) {
    const sumUnits = Math.round((patch.electronicBarter + patch.electronicGeneral) * accountScale);
    if (sumUnits !== after || plan.barter + plan.general !== deltaUnits) fail('券桶合计与抵扣券总额不一致，已阻止记账', 409);
  }
  const postedAt = actor.postingAt || new Date().toISOString();
  const lock = nextInviteLock(store, m, root, currencyKey, type, serviceId, deltaUnits, after);
  const lockPatch = lock ? { [inviteLockField]: lock.after / accountScale } : {};
  store.put('members', m.id, { ...m, [def[0]]: after / accountScale, ...patch, ...lockPatch });
  const log = store.put('platformCurrencyLogs', store.id('account-'), { user_id: m.id, tenantId: m.tenantId, currency: currencyKey, money: deltaUnits / accountScale, before: before / accountScale, after: after / accountScale, units: deltaUnits, scale: accountScale, type, service_ids: serviceId, memo: note, actor: actor.subject, postedAt, source: 'local', ...(plan ? { bucketUnits: { barter: plan.barter, general: plan.general }, buckets: { barter: plan.barter / accountScale, general: plan.general / accountScale } } : {}), ...(lock ? { inviteLockUnits: lock.after / accountScale, inviteLockUsed: lock.used / accountScale, inviteLockRestored: lock.restored / accountScale } : {}) });
  // 总账号镜像：会员 +Δ 则总账号 −Δ，反之亦然。
  // 写在这里而不是各业务函数里，是为了让「总账号余额 + Σ会员余额 = 0」由记账动作本身保证；
  // 任何绕过这个函数的改动都会在后台对账页暴露成差额，而不是悄悄把账做平。
  mirrorRootPosting(store, { currencyKey, units: deltaUnits, memberId: m.id, type, serviceId, note, actor, at: postedAt });
  return log;
}

export function allocatedCents(store, orderId) {
  const settlements = store.all('platformSettlements').filter(s => s.order_id === orderId && s.statusb === 'completed').reduce((n, s) => n + cents(s.amount), 0);
  const rewards = store.all('platformDraws').filter(d => d.status === 'completed').flatMap(d => d.funding || []).filter(f => f.order_id === orderId).reduce((n, f) => n + f.cents, 0);
  return settlements + rewards;
}
