/**
 * 统一的券追回服务（clawback）。
 *
 * 为什么抽这一层：历史上每一处「把发出去的券再收回来」的业务都各自写了一遍逻辑，
 * 于是同一个问题会以三种不同的形态出现 ——
 *   · 余额不足就整笔抛错（整批冲回滚掉，一次要钱的人都动不了）
 *   · 追回一部分照样标「已冲回」（剩下的钱从此没人管）
 *   · 不看冻结，把会员另一张待支付订单占住的券也扣走了
 *
 * 三条铁律（所有调用方共享同一套语义）：
 *   1. **只动可动用余额**：已被其它待支付订单冻结的券一律不碰，见 voucher-reservation.mjs；
 *   2. **追多少记多少**：追不全就记 outstanding（待追回），绝不把总额标成「已冲回」；
 *   3. **成对科目同生共死**：券冲回 ↔ 消费积分还原必须同额，且整笔记在一个事务里 ——
 *      曾经踩过坑：这几步不是原子的，扣完券写状态失败后，下一轮照着旧缺口再扣一次。
 *
 * 覆盖四条业务线：
 *   - 好物优选推广奖励退款冲回   → referralRewards.outstandingCents（分）
 *   - 未中奖直推即时兑换冲回     → groupReferralExchanges.outstandingUnits
 *   - 拼团抽奖奖励运营冲回       → platformDraws.reversalOutstanding[].units
 *   - 退款撤回赠送算力积分       → order.reportingPointsReward.outstandingUnits
 *
 * 单位说明：金额一律用 **units**（1 元 = 10000 units，1 分 = 100 units，见 account-amount.mjs）。
 * referral 那条线历史上是「分」，用 dollarsToUnits 换算后继续走的同一套逻辑。
 */
import { postAccountExact } from './platform-accounts.mjs';
import { takeBuckets } from './voucher-buckets.mjs';
import { accountScale } from './account-amount.mjs';
import { spendableUnits } from './voucher-reservation.mjs';
import { restoreReferralExchange } from './reporting-exchange.mjs';

export const clawbackSystem = { role: 'admin', subject: 'automatic' };

/** 1 分 = 100 units；追回默认按整分截断，避免出现无法整除的尾巴 */
export const unitsPerCent = 100;

export const centsToUnits = cents => Math.round(Number(cents) || 0) * unitsPerCent;
export const unitsToCents = units => Math.floor(Number(units) || 0) / unitsPerCent;

export const iso = value => new Date(value).toISOString();

/**
 * 本次最多能动多少 units。
 *
 * 关键是「可动用」而非「账户余额」：会员账上可能显示有钱，但其中一部分已经被
 * 另一张待支付订单在预下单时冻结（承诺给在线收款了），那部分动不得。
 */
export function clawbackPlan(store, { memberId, currency = 'currency_xfq', units, minUnits = unitsPerCent }) {
  const wanted = Math.max(0, Math.floor(Number(units) || 0));
  if (!wanted) return 0;
  const available = spendableUnits(store, memberId, currency, '');
  return Math.min(wanted, Math.floor(available / minUnits) * minUnits);
}

/**
 * 执行追回：不够的部分不追、不报错，作为 outstanding 留给调用方登记。
 *
 * @param units        要追回的总额（units）
 * @param pointsPerUnit 每追回 1 units 券需要同步还原多少消费积分（0 = 不成对）
 * @returns {{ taken, takenPoints, outstanding }} taken 为实际追回额，outstanding 为缺口
 */
export function clawbackTake(store, {
  memberId, currency = 'currency_xfq', units, minUnits = unitsPerCent, pointsPerUnit = 0,
  serviceId, type, note, pointNote, actor, now = Date.now(), buckets: bucketPlanner
}) {
  const wanted = Math.max(0, Math.floor(Number(units) || 0));
  const taken = clawbackPlan(store, { memberId, currency, units: wanted, minUnits });
  let takenPoints = 0;
  const logs = [];
  if (taken > 0) {
    // 抵扣券分桶：调用方给了原始凭证就按它原路回冲（reverseByGrantPlan），
    // 没给才退回「先扣易货专用、再扣通用」的兜底，避免某个桶被扣成负数。
    const member = store.get('members', memberId);
    const bucketOptions = currency === 'currency_cny'
      ? { buckets: (bucketPlanner ? bucketPlanner(member, taken) : takeBuckets(member, taken)) }
      : {};
    logs.push(postAccountExact(store, memberId, currency, -taken, type, serviceId, note, actor, '', bucketOptions).id);
    if (pointsPerUnit) {
      takenPoints = Math.round(taken * pointsPerUnit);
      if (takenPoints) logs.push(postAccountExact(store, memberId, 'currency_lmt', takenPoints, type, serviceId, pointNote || note, actor, '').id);
    }
  }
  return { taken, takenPoints, outstanding: wanted - taken, logs, at: iso(now) };
}

/**
 * 逐笔 seir 事务包裹的统一写法。
 *
 * 为什么要单独成一层：自动补追没有外层事务，而「扣券 + 积分还原 + 写状态」三者必须原子 ——
 * 失败整笔回滚，下一轮按同样的缺口重来。
 *
 * @param fn 事务体，返回 true 表示这笔已经追完
 * @returns {boolean} 是否追完（false = 还没追完或已回滚）
 */
export function recoverOne(store, targetId, actor, label, fn) {
  let finished = false;
  try {
    store.transaction(() => { finished = Boolean(fn()); });
  } catch (error) {
    finished = false;
    store.audit(actor.subject, label + '补追失败，整笔已回滚，待下次重试：' + String(error.message).slice(0, 200), targetId);
  }
  return finished;
}

const eligible = (row, memberId) => (!memberId || row.memberId === memberId || row.inviterId === memberId || row.userId === memberId);

/**
 * 自动补追所有待追回记录（定时任务调用）。
 *
 * 「有余多少、追多少」：账户有进账才追，绝不把余额追成负数，也不重复追同一份钱。
 * 三条业务线的缺口分别登记在各自的记录上（保持单一事实来源，不做第二份台账）。
 */
export function recoverVoucherClawbacks(store, { memberId = '', actor = clawbackSystem, now = Date.now(), limit = 200, kinds = ['referral', 'exchange', 'draw', 'reporting'] } = {}) {
  const at = iso(now);
  let recovered = 0, remaining = 0;
  const byKind = { referral: 0, exchange: 0, draw: 0, reporting: 0 };

  // ① 好物优选推广奖励：refundReferral 追不全时留下的 reversing 记录
  for (const row of store.all('referralRewards')
    .filter(row => kinds.includes('referral') && row.status === 'reversing' && (Number(row.outstandingCents) || 0) > 0 && eligible(row, memberId))
    .sort((a, b) => String(a.reversedAt || a.issuedAt || '').localeCompare(String(b.reversedAt || b.issuedAt || '')))
    .slice(0, limit)) {
    const member = store.get('members', row.memberId);
    if (!member || member.status !== 'normal') continue;
    // 缺口优先按 units 读：新口径的奖励常带半分（0.125 元 = 12.5 分），
    // 用 centsToUnits 会把 12.5 分四舍五入成 13 分，补追时多扣会员 50 units。
    const wantedUnits = Number(row.outstandingUnits) || centsToUnits(row.outstandingCents);
    const planned = clawbackPlan(store, { memberId: row.memberId, units: wantedUnits });
    if (planned <= 0) { remaining++; continue; }
    const done = recoverOne(store, row.id, actor, '营销推广奖励', () => {
      // 旧记录的间推兑换只有消费积分一段；新记录是「算力积分 + 消费积分」两段，按原路还原。
      const legacyExchange = row.form === 'exchange' && !(Number(row.fromPointsUnits) || 0) && !(Number(row.fromQuotaUnits) || 0);
      const res = clawbackTake(store, {
        memberId: row.memberId, serviceId: row.orderId, type: 'referral-reverse',
        units: wantedUnits, pointsPerUnit: row.form === 'exchange' && legacyExchange ? 1 : 0,
        note: '营销推广奖励补追回（账户余额已补足）',
        pointNote: '营销推广奖励补追回，权益转换原路还原', actor, now
      });
      const restored = row.form === 'exchange' && !legacyExchange && res.taken > 0
        ? restoreReferralExchange(store, row, res.taken, { actor, now, note: '营销推广奖励补追回，权益转换原路还原' })
        : { pointsUnits: 0, quotaUnits: 0 };
      const outstandingCents = (Number(row.outstandingCents) || 0) - res.taken / unitsPerCent;
      store.put('referralRewards', row.id, {
        ...row, status: outstandingCents > 0 ? 'reversing' : 'reversed',
        reversedCents: (Number(row.reversedCents) || 0) + res.taken / unitsPerCent, outstandingCents,
        outstandingUnits: Math.max(0, wantedUnits - res.taken),
        restoredPointsUnits: (Number(row.restoredPointsUnits) || 0) + restored.pointsUnits,
        restoredQuotaUnits: (Number(row.restoredQuotaUnits) || 0) + restored.quotaUnits,
        outstandingNote: outstandingCents > 0 ? '账户余额不足，仍待追回 ' + outstandingCents.toFixed(2) + ' 元' : '',
        recoveredAt: at, ...(outstandingCents > 0 ? {} : { reversedAt: at })
      }, row.version);
      if (outstandingCents <= 0) store.audit(actor.subject, '营销推广奖励待追回金额已全部追回', row.id);
      return outstandingCents <= 0;
    });
    if (done) { recovered++; byKind.referral++; } else remaining++;
  }

  // ② 未中奖直推即时兑换：券与消费积分是成对科目，补追必须同额还原
  for (const row of store.all('groupReferralExchanges')
    .filter(row => kinds.includes('exchange') && row.status === 'reversing' && (Number(row.outstandingUnits) || 0) > 0 && eligible(row, memberId))
    .sort((a, b) => String(a.reversedAt || a.executedAt || '').localeCompare(String(b.reversedAt || b.executedAt || '')))
    .slice(0, limit)) {
    const member = store.get('members', row.inviterId);
    if (!member || member.status !== 'normal') continue;
    // 现金版一次发的是「消费券 + 抵扣券」两张，补追必须两张一起追；
    // 历史回执只有 issuedUnits（单币种消费券），按同一形状读，不留旧数据死角。
    const issued = Array.isArray(row.issuedSplit) && row.issuedSplit.length ? row.issuedSplit : [{ currency: 'currency_xfq', units: Number(row.issuedUnits) || 0 }];
    const alreadyReversed = new Map((row.reversedSplit || []).map(r => [r.currency, Number(r.units) || 0]));
    // 历史回执没记 reversedSplit，只有 reversedUnits：补回成单币种已追回额，避免重复追。
    if (!alreadyReversed.size && Number(row.reversedUnits) > 0 && issued.length === 1) alreadyReversed.set(issued[0].currency, Number(row.reversedUnits));
    const open = issued.map(part => ({ currency: part.currency, units: Math.max(0, part.units - (alreadyReversed.get(part.currency) || 0)) })).filter(part => part.units > 0);
    if (!open.length) { remaining++; continue; }
    if (open.every(part => clawbackPlan(store, { memberId: row.inviterId, currency: part.currency, units: part.units, minUnits: 1 }) <= 0)) { remaining++; continue; }
    const done = recoverOne(store, row.id, actor, '未中奖直推即时兑券', () => {
      let takenTotal = 0;
      for (const part of open) {
        const res = clawbackTake(store, {
          memberId: row.inviterId, currency: part.currency, serviceId: row.drawId, type: 'group-referral-exchange',
          units: part.units, minUnits: 1, pointsPerUnit: 0,
          note: '未中奖直推即时兑券补追回：' + (row.reversalReason || '账户余额已补足'), actor, now
        });
        alreadyReversed.set(part.currency, (alreadyReversed.get(part.currency) || 0) + res.taken);
        takenTotal += res.taken;
      }
      // 积分只按实际追回到的券额恢复，追不回的券不能变成积分。
      if (takenTotal > 0) postAccountExact(store, row.inviterId, 'currency_lmt', takenTotal, 'group-referral-exchange', row.drawId, '未中奖直推消费积分补恢复：' + (row.reversalReason || '账户余额已补足'), { ...actor, postingAt: at });
      const outstandingSplit = issued.map(part => ({ currency: part.currency, units: Math.max(0, part.units - (alreadyReversed.get(part.currency) || 0)) })).filter(part => part.units > 0);
      const outstandingUnits = outstandingSplit.reduce((n, part) => n + part.units, 0);
      store.put('groupReferralExchanges', row.id, {
        ...row, status: outstandingUnits > 0 ? 'reversing' : 'reversed',
        reversedUnits: issued.reduce((n, part) => n + part.units, 0) - outstandingUnits, outstandingUnits,
        reversedSplit: [...alreadyReversed].map(([currency, units]) => ({ currency, units })), outstandingSplit,
        recoveredAt: at, ...(outstandingUnits > 0 ? {} : { reversedAt: at })
      }, row.version);
      return outstandingUnits <= 0;
    });
    if (done) { recovered++; byKind.exchange++; } else remaining++;
  }

  // ③ 拼团抽奖奖励运营冲回：缺口记在开奖记录上，避免为了一次追不回而整笔回滚
  for (const draw of store.all('platformDraws').filter(d => kinds.includes('draw') && Array.isArray(d.reversalOutstanding) && d.reversalOutstanding.length)) {
    const open = draw.reversalOutstanding.filter(row => (Number(row.outstandingUnits) || 0) > 0 && eligible(row, memberId));
    if (!open.length) continue;
    const next = [...draw.reversalOutstanding];
    let changed = false;
    for (const row of open) {
      const member = store.get('members', row.userId);
      if (!member || member.status !== 'normal') continue;
      const wantedUnits = Math.floor(Number(row.outstandingUnits) || 0);
      if (clawbackPlan(store, { memberId: row.userId, currency: row.currency, units: wantedUnits, minUnits: 1 }) <= 0) { remaining++; continue; }
      const item = next.find(r => r === row);
      const done = recoverOne(store, draw.id, actor, '拼团抽奖奖励', () => {
        const res = clawbackTake(store, {
          memberId: row.userId, currency: row.currency, serviceId: draw.id,
          type: row.kind === 'leader' ? 'draw-leader' : 'draw', units: wantedUnits, minUnits: 1,
          note: '促销奖励补追回：' + (row.reason || '账户余额已补足'), actor, now
        });
        item.takenUnits = (Number(item.takenUnits) || 0) + res.taken;
        item.outstandingUnits = wantedUnits - res.taken;
        item.recoveredAt = at;
        item.reversedAt = item.outstandingUnits > 0 ? '' : at;
        return item.outstandingUnits <= 0;
      });
      if (done) { recovered++; byKind.draw++; } else remaining++;
      changed = true;
    }
    if (changed) store.put('platformDraws', draw.id, { ...draw, reversalOutstanding: next }, draw.version);
  }

  // ④ 退款撤回赠送权益：缺口记在订单的 reportingPointsReward 上（订单本身就是发放记录）。
  // 追回顺序与冲回时一致 —— 先拿算力积分余额，不足部分按 1∶1 追回当初兑换到手的抵扣券；
  // 新口径（×1 直接发的抵扣券）另有 outstandingVoucherUnits，单独按券账户补追。
  for (const order of store.orders()) {
    const reward = order.reportingPointsReward;
    if (!reward || reward.reversedAt || !kinds.includes('reporting')) continue;
    const owed = Math.floor(Number(reward.outstandingUnits) || 0);
    const owedVoucher = Math.floor(Number(reward.outstandingVoucherUnits) || 0);
    if (owed <= 0 && owedVoucher <= 0) continue;
    if (memberId && order.memberId !== memberId) continue;
    const member = store.get('members', order.memberId);
    if (!member || member.status !== 'normal') continue;
    const plan = (owed > 0 ? clawbackPlan(store, { memberId: order.memberId, currency: 'currency_bdjf', units: owed, minUnits: 1 })
      + clawbackPlan(store, { memberId: order.memberId, currency: 'currency_cny', units: owed, minUnits: 1 }) : 0)
      + (owedVoucher > 0 ? clawbackPlan(store, { memberId: order.memberId, currency: 'currency_cny', units: owedVoucher, minUnits: 1 }) : 0);
    if (plan <= 0) { remaining++; continue; }
    const done = recoverOne(store, order.id, actor, '赠送权益退款撤回', () => {
      const fromPoints = owed > 0 ? clawbackTake(store, {
        memberId: order.memberId, currency: 'currency_bdjf', units: owed, minUnits: 1,
        serviceId: order.id, type: 'reporting_refund', note: '订单退款撤回赠送算力积分补追回（账户余额已补足）', actor, now
      }) : { taken: 0, outstanding: 0, logs: [] };
      const fromVoucherForPoints = fromPoints.outstanding > 0 ? clawbackTake(store, {
        memberId: order.memberId, currency: 'currency_cny', units: fromPoints.outstanding, minUnits: 1,
        serviceId: order.id, type: 'reporting_refund', note: '订单退款追回已自动兑换的算力积分补追回（1∶1）', actor, now
      }) : { taken: 0, outstanding: fromPoints.outstanding, logs: [] };
      const fromOwnVoucher = owedVoucher > 0 ? clawbackTake(store, {
        memberId: order.memberId, currency: 'currency_cny', units: owedVoucher, minUnits: 1,
        serviceId: order.id, type: 'reporting_voucher_refund', note: '订单退款撤回赠送抵扣券补追回（账户余额已补足）', actor, now
      }) : { taken: 0, outstanding: 0, logs: [] };
      const leftPoints = fromVoucherForPoints.outstanding;
      const leftVoucher = fromOwnVoucher.outstanding;
      const next = {
        ...reward,
        reversedUnits: (Number(reward.reversedUnits) || 0) + fromPoints.taken,
        ...(reward.reversedVoucherUnits == null && owedVoucher <= 0
          ? { recoveredElectronicUnits: (Number(reward.recoveredElectronicUnits) || 0) + fromVoucherForPoints.taken + fromOwnVoucher.taken }
          : { reversedVoucherUnits: (Number(reward.reversedVoucherUnits) || 0) + fromVoucherForPoints.taken + fromOwnVoucher.taken }),
        outstandingUnits: leftPoints,
        outstandingVoucherUnits: leftVoucher,
        outstandingNote: [leftPoints > 0 ? '尚有 ' + (leftPoints / accountScale) + ' 算力积分' : '', leftVoucher > 0 ? '尚有 ' + (leftVoucher / accountScale) + ' 抵扣券' : ''].filter(Boolean).join('、') + (leftPoints > 0 || leftVoucher > 0 ? ' 未追回，账户有余额时自动补追' : ''),
        recoveredAt: at
      };
      if (leftPoints <= 0 && leftVoucher <= 0) {
        // 缺口清零即目标达成：目标值本来就是按退款比例算出来的，追满缺口就说明这笔已经冲回完成。
        next.reversedAt = at;
        next.reversalLogId = [...fromPoints.logs, ...fromVoucherForPoints.logs, ...fromOwnVoucher.logs].at(-1) || next.reversalLogId || '';
        next.reversalStatus = 'reversed';
        delete next.outstandingNote;
      } else {
        next.reversalStatus = 'reversing';
      }
      store.saveOrder({ ...order, reportingPointsReward: next });
      return leftPoints <= 0 && leftVoucher <= 0;
    });
    if (done) { recovered++; byKind.reporting++; } else remaining++;
  }

  return { recovered, remaining, byKind };
}
