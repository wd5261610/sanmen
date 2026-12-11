/**
 * 邀请赠券（分层出资 · 固定金额 · 长期有效）
 *
 * 规则（2026-11-30 晚定稿，v6）：
 *   - 老会员分享邀请码，新会员扫码首次注册即得**固定 200 抵扣券**（后台可调 giftYuan，默认 200）；
 *   - 出资方按**层级**分：
 *       · 第一级会员（邀请人 = 总账号「渔洲易选」）→ 由**总账号出资**，邀请人余额一分不动；
 *       · 第二级及以下（邀请人是普通会员）→ 扣他自己的抵扣券账户（先易货专用桶、后通用桶）；
 *         **不够 200 时整个拉新直接失败**（2026-12-04 起）：注册与补绑一律拒绝，
 *         提示「邀请人抵扣券已用完」，不建会员、不写绑定、不动任何账户。
 *   - v6 相对 v5 的差别：**拉新专项券（currency_growth）已整体下线**。
 *     首批种子会员的 20000 恢复为普通抵扣券，既能购物、也能拉新，
 *     所以出资顺序退回「直接扣邀请人自己的抵扣券」这一段，不再有专款专用的前置扣减。
 *   - 邀请码**长期有效、可反复使用**：每一位通过它注册的新会员都按上面的层级规则发券；
 *   - **收到的赠券只能消费、不能再转送**（2026-12-04 补充）：新会员入账的这 200 会记进
 *     members.inviteLockUnits（由 postAccountExact 维护），算「可出资额度」时先扣除，
 *     所以他自己能花、但不能拿这 200 去邀请下一个人。花掉之后锁定自动递减，
 *     不影响他以后用自有券（后台发放、消费返券等）拉新；
 *   - 同一新会员一生只发一次（幂等键 inviteeId）；
 *   - 记账：总账号出资只写会员一笔入账，对手方由 postAccountExact 的镜像自动生成；
 *     邀请人出资写两笔（邀请人出账 + 新会员入账），两笔镜像互相抵消，总账号净变化为 0。
 *     绝不写成「会员之间转账」以外的第三种记法 —— 恒等式仍由记账动作本身保证。
 *
 * 两条硬约束（改代码时不要破坏）：
 *   1. 赠券规则**必须与拉新成败一致**（2026-12-04 起）：邀请人付不出这 200，就不许把新人拉进来。
 *      调用方必须在**写入会员 / 绑定关系之前**调 assertInviteGiftAvailable()，靠事务整体回滚；
 *      其余异常（记账失败等）仍只记 skipped，不改变注册结果。
 *   2. 账户出账只能走 postAccountExact，不得直接改余额，否则「总账号 + Σ会员 = 0」的对账会破。
 *
 * v3 → v4 的差别：v3 一律由总账号出资（邀请人一分不掏），
 * 现在只有第一级由总账号出，往下每一级都由邀请人自己掏 200 —— 拉新成本顺着关系链往下传，
 * 也避免「无限层级都吃平台」。
 */
import { fail } from './domain.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { isRootMember } from './root-account.mjs';
import { spendableUnits } from './voucher-reservation.mjs';
import { takeBuckets } from './voucher-buckets.mjs';

export const inviteGiftModel = 'invite-gift-tiered-v6';
/**
 * 历史模型名：只用于识别存量记录，不参与任何计算。
 * v5 的存量记录里可能写着「拉新专项券出资 xx 元」，读的时候按 ownUnits + growthUnits 合计即可；
 * 新记录 growthUnits 恒为 0。
 */
export const inviteGiftLegacyModels = ['invite-gift-tiered-v5', 'invite-gift-tiered-v4', 'invite-gift-fixed-v2'];
export const inviteGiftKind = 'inviteGifts';
export const inviteGiftCurrency = 'currency_cny';
/** 默认每次邀请送出的抵扣券金额（元） */
export const inviteGiftDefaultYuan = 200;
/** 单次赠券硬上限：后台只能往下调，不能突破 */
export const inviteGiftHardMaxYuan = 2000;
/** v1 遗留冻结的占位订单号前缀：只用于识别与释放，v2 不再新建 */
export const giftHoldId = code => 'invite:' + code;
const legacyHoldPrefix = 'invite:';

const iso = time => new Date(time).toISOString();
export const unitsToYuan = units => (Number(units || 0) / accountScale).toFixed(2);

/** 出资方标签：一级归总账号，往下归邀请人本人 */
export const inviteGiftPayerRoot = 'platform-root';
export const inviteGiftPayerInviter = 'inviter';
export const inviteGiftPayerLabels = {
  [inviteGiftPayerRoot]: '渔洲易选总账号',
  [inviteGiftPayerInviter]: '邀请人抵扣券账户'
};

/** 这位邀请人的码发出的赠券由谁掏：总账号（第一级）还是邀请人本人 */
export function inviteGiftPayer(inviter) {
  return isRootMember(inviter) ? inviteGiftPayerRoot : inviteGiftPayerInviter;
}

function defaultRule() {
  return {
    model: inviteGiftModel,
    giftYuan: String(inviteGiftDefaultYuan),
    maxYuan: String(inviteGiftHardMaxYuan),
    version: 0, updatedAt: '', updatedBy: ''
  };
}

export function inviteGiftRule(store) {
  const stored = store.setting('inviteGift') || {};
  const rule = { ...defaultRule(), ...stored };
  // 存量库可能只有 v1 的 maxYuan（老会员自填上限），没有 giftYuan：
  // 此时回落到默认 200，绝不能把 maxYuan(2000) 当成每次发放额，那会一次扣掉老会员两千。
  if (!stored.giftYuan) rule.giftYuan = String(inviteGiftDefaultYuan);
  // 模型名以代码为准：存量设置里存着 v4，不能让它盖住当前口径
  rule.model = inviteGiftModel;
  return rule;
}

/** 元 → 账户单位，并校验区间（后台上限不得突破硬上限） */
export function giftAmountToUnits(value, maxYuan = inviteGiftHardMaxYuan) {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) fail('赠券金额须为非负数，最多两位小数', 400);
  const yuan = Number(text);
  const cap = Math.min(Number(maxYuan) || inviteGiftHardMaxYuan, inviteGiftHardMaxYuan);
  if (!(yuan > 0)) fail('赠券金额必须大于 0', 400);
  if (yuan > cap) fail('单次赠券不能超过 ' + cap + ' 券', 400);
  return accountUnits(text);
}

/** 每次邀请固定发放的额度（账户单位）。0 表示后台关闭了赠券 */
export function inviteGiftUnits(store) {
  const rule = inviteGiftRule(store);
  const cap = Math.min(Number(rule.maxYuan) || inviteGiftHardMaxYuan, inviteGiftHardMaxYuan);
  const yuan = Number(rule.giftYuan);
  if (!(yuan > 0)) return 0;
  return accountUnits(Math.min(yuan, cap).toFixed(2));
}

/**
 * 出资构成：**直接扣邀请人自己的抵扣券**（v6，2026-11-30 晚）。
 *
 * 拉新专项券下线后，出资只有一段：本人可用抵扣券。
 * 赠券是「券的转移」而不是消费，所以两桶合计都可以出资
 * （转给新会员后按新会员身份重新拆一半）——只认通用券会把裂变链卡死在第二级。
 *
 * 2026-12-04 起多一条：**别人送的 200 赠券不能再拿去拉新**。
 * 这部分额度记在 members.inviteLockUnits 里（由 postAccountExact 维护），
 * 只能消费，算可出资额度时要先扣掉。所以这里返回三个数：
 *   spendableUnits   账户可用券（余额 − 其它订单冻结），含赠券
 *   lockedUnits      其中属于赠券、只能消费的部分
 *   availableUnits   真正能拿去出资的额度 = spendableUnits − lockedUnits
 *
 * 返回的 availableUnits 是「这次最多能拿出多少」，总账号出资时为无限。
 * growthUnits / fromGrowthUnits 保留为 0，只为兼容存量调用方与后台展示字段。
 */
export function inviteFundingBreakdown(store, member, units = 0) {
  const payer = inviteGiftPayer(member);
  if (payer === inviteGiftPayerRoot) {
    return { payer, growthUnits: 0, spendableUnits: Number.POSITIVE_INFINITY, lockedUnits: 0, ownSpendableUnits: Number.POSITIVE_INFINITY, availableUnits: Number.POSITIVE_INFINITY, fromGrowthUnits: 0, fromOwnUnits: 0 };
  }
  const spendable = spendableUnits(store, member?.id || '', inviteGiftCurrency);
  // 锁定不会超过余额：后台直接改余额、或历史数据没写这个字段，都不会算出负数
  const lockedUnits = Math.min(spendable, inviteLockedUnits(member));
  const available = Math.max(0, spendable - lockedUnits);
  return {
    payer, growthUnits: 0,
    spendableUnits: spendable,
    lockedUnits,
    ownSpendableUnits: available,
    availableUnits: available,
    fromGrowthUnits: 0,
    fromOwnUnits: Math.max(0, Math.min(units, available))
  };
}

/** 账户里「只能消费、不能拉新」的赠券额度（单位：账户单位） */
export function inviteLockedUnits(member) {
  return Math.max(0, Math.round(Number(member?.inviteLockUnits || 0) * accountScale));
}

/** 某个会员的邀请码会不会真的发得出券：一级无限额，往下看本人「可出资」的抵扣券 */
export function inviteGiftReadiness(store, memberId) {
  const units = inviteGiftUnits(store);
  const member = memberId ? store.get('members', memberId) : null;
  const funding = inviteFundingBreakdown(store, member, units);
  return {
    units,
    payer: funding.payer,
    fundedBy: funding.payer,
    fundedByLabel: inviteGiftPayerLabels[funding.payer],
    availableUnits: funding.availableUnits,
    spendableUnits: funding.spendableUnits,
    lockedUnits: funding.lockedUnits,
    growthUnits: 0,
    ownUnits: funding.ownSpendableUnits,
    ready: units > 0 && funding.availableUnits >= units,
    reason: units > 0 && funding.availableUnits < units
      ? (funding.spendableUnits >= units ? 'gift-locked' : 'insufficient')
      : ''
  };
}

/** 券不够时的统一文案与错误码：前端据此把提示放在邀请区，而不是当成登录失败 */
export const inviteGiftEmptyMessage = '邀请人抵扣券已用完，暂时无法完成邀请注册';
export const inviteGiftEmptyCode = 'INVITER_VOUCHER_EMPTY';
/**
 * 老会员本人看到的解释（2026-12-04）：账户里还有券、但都是别人送的赠券。
 * 对外（扫码的新人）仍用上面那句中性文案，不向陌生人解释账户构成。
 */
export const inviteGiftLockedMessage = '你的抵扣券来自邀请赠券，只能用于消费，不能用于邀请新会员';

/**
 * 这个邀请人现在到底能不能送出赠券。
 *
 * 返回 true 表示「拉新必须被拒绝」：
 *   - 后台把赠券关了（units = 0）不算拦截，那种情况下拉新照常、只是不发券；
 *   - 邀请人不存在、或本人可用券 < 单次发放额（含被待支付订单冻结的部分），算拦截；
 *   - 总账号出资（一级）无限额，永远返回 false。
 */
export function inviteGiftBlocked(store, memberId) {
  const units = inviteGiftUnits(store);
  if (!(units > 0)) return false;
  const member = memberId ? store.get('members', memberId) : null;
  if (!member) return true;
  return inviteFundingBreakdown(store, member, units).availableUnits < units;
}

/**
 * 被拦住的原因，给前端说人话用：
 *   ''            可以拉新
 *   'insufficient' 券真的不够 200（含被待支付订单冻住的）
 *   'gift-locked'  券够 200，但全是别人送的赠券 —— 只能消费，不能转送
 * 两句话的说法不一样，混成一句会让会员以为自己的券丢了。
 */
export function inviteGiftBlockReason(store, memberId) {
  const units = inviteGiftUnits(store);
  if (!(units > 0)) return '';
  const member = memberId ? store.get('members', memberId) : null;
  if (!member) return 'insufficient';
  const funding = inviteFundingBreakdown(store, member, units);
  if (funding.availableUnits >= units) return '';
  return funding.spendableUnits >= units ? 'gift-locked' : 'insufficient';
}

/**
 * 拉新前置校验（2026-12-04）。**必须在写入会员 / 绑定关系之前调用**，抛错由调用方事务整体回滚。
 *
 * 为什么不能只是「不发券」：新会员拿不到 200 券，却已经被挂到一条推荐链上并激活消费资格，
 * 老会员等于白拉一个人、新人白注册一次，事后既不能换推荐人也不能补发（幂等键已占）。
 * 所以这里要做成硬门槛：券不够就明确告诉扫码的人「邀请人抵扣券已用完」，让他先别注册。
 */
export function assertInviteGiftAvailable(store, memberId) {
  if (!inviteGiftBlocked(store, memberId)) return;
  throw Object.assign(new Error(inviteGiftEmptyMessage), { status: 409, code: inviteGiftEmptyCode });
}

/**
 * 后台设置：每次邀请送多少 + 单次上限。
 * 两个都只能往下调，硬上限 2000 不可突破。
 */
export function saveInviteGiftRule(store, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const old = inviteGiftRule(store);
    if (Number(input.version) !== Number(old.version)) fail('设置已更新，请刷新后重试', 409);
    const maxText = String(input.maxYuan ?? old.maxYuan).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(maxText)) fail('单次赠券上限须为正数，最多两位小数', 400);
    const maxYuan = Number(maxText);
    if (!(maxYuan > 0) || maxYuan > inviteGiftHardMaxYuan) fail('单次赠券上限须为 1 至 ' + inviteGiftHardMaxYuan + ' 券', 400);
    const giftText = String(input.giftYuan ?? old.giftYuan).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(giftText)) fail('每次邀请赠送金额须为正数，最多两位小数', 400);
    const giftYuan = Number(giftText);
    if (!(giftYuan > 0) || giftYuan > maxYuan) fail('每次邀请赠送金额须为 1 至 ' + maxYuan + ' 券', 400);
    const row = { ...old, model: inviteGiftModel, giftYuan: giftText, maxYuan: maxText, version: Number(old.version) + 1, updatedAt: iso(now), updatedBy: actor.subject };
    store.setting('inviteGift', row);
    store.audit(actor.subject, '设置邀请赠券：每次邀请送 ' + giftText + ' 券（单次上限 ' + maxText + '）', 'inviteGift');
    return row;
  });
}

/**
 * 发放。**必须在调用方事务内执行**（微信注册整体是一个事务）。
 *
 * 额度是固定值，与邀请码上挂着的历史 gift_units 无关。
 * 出资方按层级：邀请人是总账号 → 总账号出；否则从邀请人自己的抵扣券扣。
 *
 * 可用券不足时的结果由调用方决定：2026-12-04 起调用方在写库前先跑 assertInviteGiftAvailable()，
 * 券不够根本走不到这里。这里的 insufficient 分支只作为最后一道兜底（并发下券被同时花掉等），
 * 出现即说明前置校验漏了点位，应视为异常。
 *
 * 返回 status：issued 已发放 / already 该新会员已领过 / skipped 未发放（reason 说明原因）。
 * 记账类异常不向上抛 —— 那类失败只影响券，不该把已经成立的推荐关系一起回滚。
 */
export function issueInviteGift(store, { inviteeId, inviterId, code, actor, now = Date.now() }) {
  try {
    const recordId = 'invite-gift-' + inviteeId;
    const existing = store.get(inviteGiftKind, recordId);
    if (existing) return { status: 'already', amountYuan: unitsToYuan(existing.units), currency: inviteGiftCurrency, fundedBy: existing.fundedBy || existing.source || '' };
    if (!inviteeId || !inviterId || inviteeId === inviterId || !code) return { status: 'skipped', reason: 'missing-relation' };
    const units = inviteGiftUnits(store);
    if (!(units > 0)) return { status: 'skipped', reason: 'no-quota' };
    const invitee = store.get('members', inviteeId);
    const inviter = store.get('members', inviterId);
    if (!invitee || !inviter) return { status: 'skipped', reason: 'member-missing' };

    const inviterName = inviter.name || inviter.memberId || inviterId;
    const inviteeName = invitee.name || invitee.memberId || inviteeId;
    const payingActor = actor || { subject: 'invite-gift' };
    const funding = inviteFundingBreakdown(store, inviter, units);
    const payer = funding.payer;
    // 邀请人出资时先看本人可用券（余额 − 其它订单冻结）；不够就不发，关系照常成立。
    if (payer === inviteGiftPayerInviter && funding.availableUnits < units) {
      return { status: 'skipped', reason: 'insufficient', amountYuan: unitsToYuan(units), currency: inviteGiftCurrency, fundedBy: payer };
    }

    // 邀请人出资：先扣邀请人，再给新会员入账；两笔镜像互相抵消，总账号净变化为 0。
    // 新会员入账若失败，把邀请人那笔原样冲回，绝不留下「扣了没发」。
    // 扣券时先易货专用桶、后通用桶；冲回时按同一份分摊还原。
    const fundingPlan = payer === inviteGiftPayerInviter && funding.fromOwnUnits > 0 ? takeBuckets(inviter, funding.fromOwnUnits) : null;
    if (fundingPlan) {
      postAccountExact(store, inviterId, inviteGiftCurrency, -funding.fromOwnUnits, 'invite_gift_funded', 'invite:' + inviteeId,
        '为 ' + inviteeName + ' 出资邀请赠券（从本人抵扣券扣减 ' + unitsToYuan(funding.fromOwnUnits) + '）', payingActor, '', { buckets: fundingPlan });
    }
    try {
      // 总账号出资时只写会员这一笔：对手方分录由 postAccountExact 的镜像自动生成。
      // 不要再额外「从总账号扣一次」——那会让总账号被扣两次（出资一次、镜像一次），恒等式立刻不平。
      postAccountExact(store, inviteeId, inviteGiftCurrency, units, 'invite_gift_received', inviterId,
        (payer === inviteGiftPayerRoot
          ? '渔洲易选总账号出资'
          : '老会员 ' + inviterName + ' 出资') + ' · 邀请赠券：' + inviteeName, payingActor);
    } catch (error) {
      if (payer === inviteGiftPayerInviter) {
        // 冲回原路：按出资时的同一份分摊还原，不能被自动拆成两半
        if (fundingPlan) {
          postAccountExact(store, inviterId, inviteGiftCurrency, funding.fromOwnUnits, 'invite_gift_refund', 'invite:' + inviteeId,
            '赠券入账失败，出资原路冲回：' + inviteeName, payingActor, '', { buckets: { barter: -fundingPlan.barter, general: -fundingPlan.general } });
        }
      }
      throw error;
    }
    store.put(inviteGiftKind, recordId, {
      inviterId, inviterName, inviterNumber: inviter.memberId || '',
      inviteeId, inviteeName, inviteeNumber: invitee.memberId || '',
      code: String(code).toLowerCase(), currency: inviteGiftCurrency, units, scale: accountScale,
      // lockUnits：这笔赠券会锁住新会员多少「可拉新额度」（只能消费，不能转送）。仅作审计留痕，
      // 真正生效的是 members.inviteLockUnits（记账时维护），两者不一致时以会员字段为准。
      lockUnits: units,
      at: iso(now), model: inviteGiftModel, source: payer, fundedBy: payer, payerId: inviterId,
      payerName: payer === inviteGiftPayerRoot ? '渔洲易选总账号' : inviterName,
      // 出资构成：v6 起只有一段（本人抵扣券），growthUnits 恒为 0，保留字段只为读旧记录时不报错
      growthUnits: 0, ownUnits: funding.fromOwnUnits,
      growthAmount: '0.00', ownAmount: unitsToYuan(funding.fromOwnUnits)
    });
    return { status: 'issued', amountYuan: unitsToYuan(units), currency: inviteGiftCurrency, fundedBy: payer, growthYuan: '0.00', ownYuan: unitsToYuan(funding.fromOwnUnits) };
  } catch (error) {
    return { status: 'skipped', reason: 'failed', message: error?.message || 'unknown' };
  }
}

/**
 * 释放 v1 遗留的「邀请额度」长期冻结。
 *
 * v1 的语义是「老会员先把券冻住，兑现一次后清零」，由于赠送后不会主动释放（靠清零额度失效），
 * 升级到 v2 后这些冻结再也没有人消费/释放 —— 不清理就会把老会员的抵扣券永久锁死。
 * 启动时执行一次，幂等：只处理 orderId 以 invite: 开头且仍在 held 的记录。
 */
export function releaseLegacyInviteHolds(store, now = Date.now()) {
  const at = iso(now);
  let released = 0;
  for (const row of store.all('voucherReservations')) {
    if (row.status !== 'held') continue;
    if (String(row.orderId || '').slice(0, legacyHoldPrefix.length) !== legacyHoldPrefix) continue;
    store.put('voucherReservations', row.id, { ...row, status: 'released', releasedAt: at, releaseReason: 'invite-gift-fixed-v2' }, row.version);
    released++;
  }
  if (released) store.audit('system', '升级固定赠券规则：释放旧版邀请额度冻结 ' + released + ' 笔', 'inviteGift');
  return released;
}

export function inviteGiftStats(store, now = Date.now()) {
  const rows = store.all(inviteGiftKind);
  const issuedUnits = rows.reduce((sum, row) => sum + Number(row.units || 0), 0);
  const payerOf = row => row.fundedBy || row.source || inviteGiftPayerRoot;
  const byPayer = key => {
    const list = rows.filter(row => payerOf(row) === key);
    const units = list.reduce((sum, row) => sum + Number(row.units || 0), 0);
    return { count: list.length, units, yuan: unitsToYuan(units) };
  };
  return {
    issuedCount: rows.length,
    issuedUnits,
    issuedYuan: unitsToYuan(issuedUnits),
    rootFunded: byPayer(inviteGiftPayerRoot),
    inviterFunded: byPayer(inviteGiftPayerInviter),
    lastIssuedAt: rows.length ? rows.map(row => row.at).sort().at(-1) : ''
  };
}

export function inviteGiftOverview(store, now = Date.now()) {
  const rule = inviteGiftRule(store);
  const stats = inviteGiftStats(store, now);
  const recent = store.all(inviteGiftKind)
    .slice()
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 50)
    .map(row => ({
      inviteeName: row.inviteeName, inviteeId: row.inviteeId,
      inviterName: row.inviterName, inviterId: row.inviterId,
      amountYuan: unitsToYuan(row.units), currency: row.currency, at: row.at,
      fundedBy: row.fundedBy || row.source || inviteGiftPayerRoot,
      fundedByLabel: inviteGiftPayerLabels[row.fundedBy || row.source] || inviteGiftPayerLabels[inviteGiftPayerRoot]
    }));
  return { rule, stats: { ...stats, hardMaxYuan: inviteGiftHardMaxYuan }, recent };
}
