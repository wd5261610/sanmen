import { fail } from './domain.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { isActivePromotion, isCashPromotion } from './group-promotion.mjs';
import { reservedQuotaUnits } from './points-reservation.mjs';

const DAY = 86400000;
export const shanghaiDay = time => new Date(Number(time) + 8 * 3600000).toISOString().slice(0, 10);
export const dayStart = date => Date.parse(date + 'T00:00:00+08:00');
export const nextDay = date => shanghaiDay(dayStart(date) + DAY);
export const dayCutoff = date => dayStart(date) + DAY - 1;
const iso = time => new Date(time).toISOString();
const sum = values => { const n = values.reduce((a, b) => a + BigInt(b), 0n); if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < 0n) fail('统计数值超限，请核对', 409); return Number(n); };
const rounded = (units, numerator, denominator) => Number((BigInt(units) * BigInt(numerator) + BigInt(denominator) / 2n) / BigInt(denominator));
export function groupVoucherRule(store, now = Date.now()) {
  return store.setting('groupVoucherRule') || { enabled: false, version: 0, startDate: nextDay(shanghaiDay(now)), environment: 'test', model: 'group-voucher-cycle-v1', minimumDays: 3, growthBps: 1500, firstBps: 100, nextBps: 11500, cutoff: '23:59:59.999', issueAt: '00:59', rounding: 'half-up-4/largest-remainder' };
}
export function configureGroupVouchers(store, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const old = groupVoucherRule(store, now);
    if (input.version !== old.version) fail('发放设置已更新，请刷新', 409);
    if (typeof input.enabled !== 'boolean') fail('请选择启用或暂停');
    const startDate = input.startDate || old.startDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !Number.isFinite(dayStart(startDate)) || shanghaiDay(dayStart(startDate)) !== startDate) fail('起算日期无效');
    const started = store.all('groupVoucherDays').length > 0;
    if (started && startDate !== old.startDate) fail('已有统计记录，不能改变起算日期', 409);
    if (input.enabled && !old.activatedAt && startDate < nextDay(shanghaiDay(now))) fail('首次启用须从下一个完整统计日起算', 409);
    if (!started && (!store.setting('groupVoucherRule') || startDate !== old.startDate) && startDate < nextDay(shanghaiDay(now))) fail('从启用后的下一个完整自然日起统计，不回填历史', 409);
    const row = { ...old, startDate, enabled: input.enabled, activatedAt: old.activatedAt || (input.enabled ? iso(now) : ''), version: old.version + 1, updatedAt: iso(now), updatedBy: actor.subject };
    if (row.enabled) for (const p of store.all('promotionRedemptions').filter(p => ['pending-configuration', 'pending'].includes(p.status))) store.put('promotionRedemptions', p.id, { ...p, status: 'stopped', stoppedAt: iso(now), note: '统一切换平台消费券规则，旧计划停止，保留历史' });
    store.setting('groupVoucherRule', row); store.audit(actor.subject, '保存拼团消费券发放设置', row.startDate); return row;
  });
}

// Largest remainder in integer ten-thousandths: exact total, stable ties, no overdraw.
export function allocateGroupVouchers(totalUnits, members) {
  const totalPoints = sum(members.map(m => m.quotaUnits));
  if (!Number.isSafeInteger(totalUnits) || totalUnits < 0 || !totalPoints || totalUnits > totalPoints) fail('本轮发放与未兑积分需要核对', 409);
  const Q = BigInt(totalPoints), P = BigInt(totalUnits);
  const rows = members.filter(m => m.quotaUnits > 0).map(m => ({ memberId: m.memberId, quotaUnits: m.quotaUnits, units: Number(P * BigInt(m.quotaUnits) / Q), remainder: P * BigInt(m.quotaUnits) % Q }));
  rows.sort((a, b) => a.remainder === b.remainder ? a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0 : a.remainder > b.remainder ? -1 : 1);
  let left = totalUnits - sum(rows.map(r => r.units));
  for (const row of rows) if (left > 0) { row.units++; left--; }
  return rows.map(({ remainder, ...r }) => r);
}
function balancesAt(store, cutoff) {
  const future = new Map();
  for (const l of store.all('platformCurrencyLogs')) {
    if (!['currency_lmt', 'currency_xfq'].includes(l.currency) || Date.parse(l.postedAt || l.createdAt) <= cutoff) continue;
    const key = l.user_id + '/' + l.currency;
    future.set(key, (future.get(key) || 0) + (Number.isSafeInteger(l.units) ? l.units : Math.round(Number(l.money) * accountScale)));
  }
  return store.all('members').filter(m => m.source !== 'synthetic' && Date.parse(m.createdAt) <= cutoff).map(m => ({ memberId: m.id, quotaUnits: accountUnits(m.quota || 0) - (future.get(m.id + '/currency_lmt') || 0), consumptionUnits: accountUnits(m.consumption || 0) - (future.get(m.id + '/currency_xfq') || 0) }));
}
export function closeGroupVoucherDay(store, date, now = Date.now()) {
  return store.transaction(() => {
    const rule = groupVoucherRule(store, now), id = 'group-day-' + date, existing = store.get('groupVoucherDays', id);
    if (existing) return existing;
    if (!rule.enabled || date < rule.startDate || now <= dayCutoff(date)) fail('尚未到完整统计日截止时间', 409);
    const previousDate = shanghaiDay(dayStart(date) - DAY), previous = store.get('groupVoucherDays', 'group-day-' + previousDate);
    if (date !== rule.startDate && !previous) fail('请先完成上一统计日，不能跳日', 409);
    const draws = store.all('platformDraws').filter(d => d.status === 'completed' && isActivePromotion(d.policy) && Date.parse(d.executedAt) >= dayStart(date) && Date.parse(d.executedAt) <= dayCutoff(date));
    const source = draws.flatMap(d => d.results.filter(r => r.win === 'yes').map(r => {
      const o = store.order(r.order_id), pay = o?.promotionPayment;
      // 统计基数 = 「抵扣后的支付部分」：v3 是消费券实付，v4 是现金实收（×100 换成万分单位）。
      // 两者在金额上等价（都是一单 60% 的那部分），换模型不影响消费券发放规模。
      const payable = pay && (isCashPromotion(pay) ? pay.cashCents * 100 : pay.consumptionUnits);
      if (!o || !isActivePromotion(pay) || pay.groupId !== d.group_id || !Number.isSafeInteger(payable)) fail('中奖支付凭证不完整', 409);
      return { drawId: d.id, groupId: d.group_id, memberId: r.user_id, orderId: o.id, consumptionUnits: payable };
    }));
    const turnoverUnits = sum(source.map(s => s.consumptionUnits)), members = balancesAt(store, dayCutoff(date));
    const quotaUnits = sum(members.map(m => m.quotaUnits)), consumptionUnits = sum(members.map(m => m.consumptionUnits));
    const cycleStart = previous?.roundId ? date : previous?.cycleStart || rule.startDate;
    const completed = store.all('groupVoucherRounds').sort((a, b) => a.sequence - b.sequence), last = completed.at(-1);
    const cycleUnits = (previous && !previous.roundId ? previous.cycleUnits : 0) + turnoverUnits;
    const days = Math.round((dayStart(date) - dayStart(cycleStart)) / DAY) + 1;
    const eligible = days >= 3 && cycleUnits > 0 && (!last || BigInt(cycleUnits) * 100n >= BigInt(last.turnoverUnits) * 115n);
    let roundId = '';
    if (eligible) {
      const totalUnits = last ? rounded(last.totalUnits, 115, 100) : rounded(cycleUnits, 1, 100);
      const allocations = allocateGroupVouchers(totalUnits, members);
      for (const a of allocations) {
        if (reservedQuotaUnits(store, a.memberId) + a.units > accountUnits(store.get('members', a.memberId)?.quota || 0)) fail('消费积分预留需要核对，统计事务未提交', 409);
      }
      roundId = 'group-round-' + date;
      store.put('groupVoucherRounds', roundId, { sequence: completed.length + 1, cycleStart, cycleEnd: date, turnoverUnits: cycleUnits, previousTurnoverUnits: last?.turnoverUnits || 0, totalUnits, quotaUnits, allocations, snapshotAt: iso(dayCutoff(date)), dueAt: iso(dayStart(nextDay(date)) + 59 * 60000), status: 'pending', environment: rule.environment, ruleVersion: rule.version, source: 'local' });
    }
    return store.put('groupVoucherDays', id, { date, turnoverUnits, cycleUnits, cycleStart, cycleDays: days, previousTurnoverUnits: last?.turnoverUnits || 0, quotaUnits, consumptionUnits, members, sourceOrders: source, drawIds: draws.map(d => d.id), roundId, cutoffAt: iso(dayCutoff(date)), environment: rule.environment, ruleVersion: rule.version, source: 'local' });
  });
}
export function issueGroupVoucherRound(store, id, now = Date.now(), actor = { role: 'admin', subject: 'automatic' }) {
  return store.transaction(() => {
    const r = store.get('groupVoucherRounds', id);
    if (!r) fail('发放轮次不存在', 404);
    if (r.status === 'completed') return r;
    if (!groupVoucherRule(store, now).enabled || r.status !== 'pending' || now < Date.parse(r.dueAt)) fail('本轮尚未到发放时间或已暂停', 409);
    // Release this round's reservations only within the same atomic transaction.
    store.put('groupVoucherRounds', id, { ...r, status: 'posting' });
    const postingActor = { ...actor, postingAt: iso(now) }, receipts = [];
    for (const a of r.allocations) if (a.units) {
      const debit = postAccountExact(store, a.memberId, 'currency_lmt', -a.units, 'group-exchange', id, '消费积分兑换消费券', postingActor);
      const credit = postAccountExact(store, a.memberId, 'currency_xfq', a.units, 'group-exchange', id, '拼团消费积分等量兑券', postingActor);
      receipts.push({ memberId: a.memberId, units: a.units, debitLogId: debit.id, creditLogId: credit.id });
    }
    store.audit(actor.subject, '拼团消费券发放完成', id);
    return store.put('groupVoucherRounds', id, { ...r, status: 'completed', issuedAt: iso(now), receipts, issuedUnits: r.totalUnits });
  });
}
export function runGroupVouchers(store, { now = Date.now(), actor = { role: 'admin', subject: 'automatic' } } = {}) {
  const rule = groupVoucherRule(store, now), result = { enabled: rule.enabled, statistics: 0, issued: 0, errors: [] };
  if (!rule.enabled) return result;
  const days = store.all('groupVoucherDays').sort((a, b) => a.date.localeCompare(b.date));
  let date = days.length ? nextDay(days.at(-1).date) : rule.startDate;
  for (let count = 0; count < 3660 && now > dayCutoff(date); count++, date = nextDay(date)) {
    try { closeGroupVoucherDay(store, date, now); result.statistics++; }
    catch (e) { result.errors.push({ date, message: e.message }); break; }
  }
  for (const r of store.all('groupVoucherRounds').filter(r => r.status === 'pending' && now >= Date.parse(r.dueAt)).sort((a, b) => a.sequence - b.sequence)) {
    try { issueGroupVoucherRound(store, r.id, now, actor); result.issued++; }
    catch (e) { result.errors.push({ roundId: r.id, message: e.message }); break; }
  }
  return result;
}

export function memberGroupVouchers(store, memberId) {
  return store.all('groupVoucherRounds').map(r => {
    const a = r.allocations.find(a => a.memberId === memberId); if (!a) return null;
    const receipt = r.receipts?.find(a => a.memberId === memberId);
    return { id: r.id, sequence: r.sequence, status: r.status, snapshotAt: r.snapshotAt, dueAt: r.dueAt, issuedAt: r.issuedAt, quotaUnits: a.quotaUnits, platformQuotaUnits: r.quotaUnits, units: a.units, debitLogId: receipt?.debitLogId, creditLogId: receipt?.creditLogId, scale: accountScale };
  }).filter(Boolean).sort((a, b) => b.sequence - a.sequence);
}
