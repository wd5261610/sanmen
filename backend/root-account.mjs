/**
 * 平台总账号：渔洲易选
 *
 * ## 它是什么
 * 平台第一个会员，其它会员都由它（直接或间接）推荐进来。它同时是**所有权益的发行方**：
 * 消费券、消费积分、抵扣券、抵扣积分（算力积分）、认购凭证，全部从它这里发出。
 *
 * ## 恒等式（改造前是「公司账户 + Σ会员 = 0」）
 *
 *     总账号余额 ＋ Σ 其它会员余额 ＝ 0
 *
 * 总账号余额恒为**负数或零**，绝对值就是"已发出、尚未被核销的权益总量"：
 *   - 一笔都没发过 → 余额 0（这正是用户说的「最大的数就是 0」）；
 *   - 发出 200 抵扣券 → 余额 −200，会员那边 +200；
 *   - 会员把券花掉（券回到平台核销）→ 余额往 0 回。
 *
 * 所以「总账号余额为正」是绝对不能出现的情况：那意味着平台凭空多出了权益。
 * postAccountExact 对总账号单独放行负余额，但一旦算出正数一律拒绝。
 *
 * ## 与旧「公司总账户」的关系
 * 旧模型把发行方记在 companyAccounts 这张独立表里，会员余额和它对账。
 * 现在发行方就是一个真实会员，companyAccounts 不再单独存余额，只作为它的视图
 * （见 company-account.mjs 的 companyAccount），这样后台页面与历史报表口径不变。
 *
 * ## 唯一写入点
 * 会员余额变动仍然只经过 postAccountExact；镜像分录挂在它调用的 mirrorRootPosting 上，
 * 业务代码一行都不用改。
 */
import { accounts, accountKeys } from './account-registry.mjs';

export const rootMemberId = 'member-root-yzyx';
export const rootMemberNumber = 'YZYX00000001';
export const rootMemberName = '渔洲易选';
/** 与会员账户一致：记账单位是万分之一元 */
export const rootScale = 10000;
/** 平台方账本流水（沿用原公司账户流水表，后台「总账号」页直接读它） */
export const rootLogKind = 'companyLedgerLogs';

const emptyBalances = () => Object.fromEntries(accountKeys.map(key => [key, 0]));

/** 取总账号；不存在就建一个零余额的。只在写入路径调用。 */
export function ensureRootMember(store, now = Date.now()) {
  const existing = store.get('members', rootMemberId);
  if (existing) return existing;
  return store.put('members', rootMemberId, {
    name: rootMemberName,
    memberId: rootMemberNumber,
    tenantId: 'local-platform',
    level: '平台总账号',
    memberType: 'normal',
    status: 'normal',
    isRoot: true,
    consumerStatus: 'root',
    // 它是第一个会员，没有上级；树上的每个人都从它往下长
    inviterId: '',
    phone: '', avatar: '', bio: '平台第一个会员，所有会员权益都由本账号发出', gender: '保密', birthday: '',
    ...Object.fromEntries(Object.values(accounts).map(([field]) => [field, 0])),
    source: 'platform', sourceLabel: '平台总账号',
    createdAt: new Date(now).toISOString()
  });
}

export const isRootMember = member => Boolean(member) && (member.id === rootMemberId || member.isRoot === true);

/** 总账号各币种余额（单位：万分之一元，恒 ≤ 0） */
export function rootBalances(store) {
  const root = ensureRootMember(store);
  const balances = emptyBalances();
  for (const key of accountKeys) {
    const value = Number(root[accounts[key][0]] || 0);
    balances[key] = Number.isFinite(value) ? Math.round(value * rootScale) : 0;
  }
  return balances;
}

/** 直接写总账号余额。只允许从 mirrorRootPosting / 期初调账进入，不对外暴露。 */
function putRootBalance(store, currencyKey, units) {
  const root = ensureRootMember(store);
  const field = accounts[currencyKey][0];
  return store.put('members', root.id, { ...root, [field]: units / rootScale });
}

/**
 * 镜像分录：会员那边 +Δ，总账号这边 −Δ；会员 −Δ，总账号 +Δ。
 * 必须与会员入账在同一个事务里调用。
 *
 * 总账号自己的变动**不再镜像**，否则等于自己扣自己，恒等式会被记两次。
 */
export function mirrorRootPosting(store, { currencyKey, units, memberId, type, serviceId, note, actor, at }) {
  if (!Object.hasOwn(accounts, currencyKey)) return null;
  if (!Number.isSafeInteger(units) || units === 0) return null;
  if (memberId === rootMemberId) return null;
  const balances = rootBalances(store);
  const before = balances[currencyKey];
  const after = before - units;
  putRootBalance(store, currencyKey, after);
  return store.put(rootLogKind, store.id('company-'), {
    currency: currencyKey,
    units: -units,
    before,
    after,
    direction: units > 0 ? 'issue' : 'recover',
    type,
    service_ids: serviceId,
    // 这里记的是「哪个会员让总账号动的」，与旧公司流水字段保持一致
    memberId,
    memo: note,
    actor: typeof actor === 'string' ? actor : actor?.subject || '',
    postedAt: at,
    source: 'local',
    account: rootMemberId
  });
}

/** 其它会员余额合计（单位：万分之一元）。总账号自己不算在内，否则重复计算。 */
export function memberTotalsWithoutRoot(store, { includeTrash = false } = {}) {
  const totals = emptyBalances();
  // store.all(kind, trash) 的第二参是「只看回收站」，不是「含回收站」；
  // 要「现役 + 回收站」必须两批都取，否则 includeTrash 反而把现役会员全漏掉。
  const members = includeTrash ? [...store.all('members'), ...store.all('members', true)] : store.all('members');
  for (const member of members) {
    if (isRootMember(member)) continue;
    for (const key of accountKeys) {
      const value = Number(member[accounts[key][0]] || 0);
      if (!Number.isFinite(value) || value === 0) continue;
      totals[key] += Math.round(value * rootScale);
    }
  }
  return totals;
}

/** 对账：总账号余额 + 其它会员合计 应为 0。差额即错账金额。 */
export function reconcileRootAccount(store) {
  const root = rootBalances(store);
  const active = memberTotalsWithoutRoot(store);
  const withTrash = memberTotalsWithoutRoot(store, { includeTrash: true });
  const rows = accountKeys.map(key => {
    const rootUnits = root[key];
    const memberUnits = active[key];
    const diffUnits = rootUnits + memberUnits;
    return {
      key,
      rootUnits,
      memberUnits,
      diffUnits,
      ok: diffUnits === 0,
      trashUnits: withTrash[key] - memberUnits
    };
  });
  return {
    ok: rows.every(item => item.ok),
    opened: true,
    openedAt: '',
    rows,
    checkedAt: new Date().toISOString()
  };
}

/**
 * 期初/调账：把总账号余额一次性设成「其它会员合计的相反数」。
 * 首次上线时用一次；之后只在发现差额时补记，幂等。
 */
export function alignRootAccount(store, { at = new Date().toISOString(), actor = 'system' } = {}) {
  const totals = memberTotalsWithoutRoot(store);
  const current = rootBalances(store);
  const plan = accountKeys
    .map(key => ({ key, target: -totals[key], current: current[key], delta: -totals[key] - current[key] }))
    .filter(item => item.delta !== 0);
  if (!plan.length) return { applied: false, plan };
  for (const item of plan) {
    const after = item.target;
    putRootBalance(store, item.key, after);
    store.put(rootLogKind, store.id('company-'), {
      currency: item.key,
      units: item.delta,
      before: item.current,
      after,
      direction: item.delta < 0 ? 'issue' : 'recover',
      type: 'root-opening',
      service_ids: '',
      memberId: '',
      memo: '总账号期初调账：与其它会员余额互为镜像（' + accounts[item.key][1] + '）',
      actor,
      postedAt: at,
      source: 'local',
      account: rootMemberId
    });
  }
  store.audit(actor, '总账号期初调账：按会员余额重设镜像 ' + plan.length + ' 个科目', rootMemberId);
  return { applied: true, plan };
}

/** 精确四位小数，正负都支持（总账号余额是负数） */
export function rootUnitsText(units) {
  const value = Number(units) || 0;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return sign + Math.floor(abs / rootScale) + '.' + String(abs % rootScale).padStart(4, '0');
}
