import { fail } from './domain.mjs';
import { shanghaiDay, dayStart, dayCutoff, groupVoucherRule } from './group-vouchers.mjs';
import { isActivePromotion, isCashPromotion } from './group-promotion.mjs';

export function groupReportRange(period, date) {
  if (!['day', 'week', 'month', 'quarter'].includes(period) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(dayStart(date)) || shanghaiDay(dayStart(date)) !== date) fail('请选择有效的报表周期和日期');
  let from = date, to = date;
  const [y, m] = date.split('-').map(Number);
  if (period === 'week') { const offset = (new Date(dayStart(date) + 8 * 3600000).getUTCDay() + 6) % 7; from = shanghaiDay(dayStart(date) - offset * 86400000); to = shanghaiDay(dayStart(from) + 6 * 86400000); }
  if (period === 'month' || period === 'quarter') { const startMonth = period === 'quarter' ? Math.floor((m - 1) / 3) * 3 : m - 1; from = `${y}-${String(startMonth + 1).padStart(2, '0')}-01`; to = shanghaiDay(Date.UTC(y, startMonth + (period === 'quarter' ? 3 : 1), 1) - 8 * 3600000 - 1); }
  return { period, from, to };
}
export function groupVoucherReport(store, { period = 'day', date = shanghaiDay(Date.now()) } = {}, now = Date.now()) {
  const range = groupReportRange(period, date), inRange = time => { const t = Date.parse(time); return Number.isFinite(t) && t >= dayStart(range.from) && t <= dayCutoff(range.to); };
  const days = store.all('groupVoucherDays').sort((a, b) => a.date.localeCompare(b.date));
  const selected = days.filter(d => d.date >= range.from && d.date <= range.to);
  const end = selected.at(-1), start = days.filter(d => d.date < range.from).at(-1);
  const rounds = store.all('groupVoucherRounds').sort((a, b) => a.sequence - b.sequence);
  const orders = store.orders().filter(o => isActivePromotion(o.promotionPayment) && inRange(o.paymentAt));
  const draws = store.all('platformDraws').filter(d => d.status === 'completed' && isActivePromotion(d.policy) && inRange(d.executedAt));
  const logs = store.all('platformCurrencyLogs').filter(l => inRange(l.postedAt || l.createdAt));
  const issued = rounds.filter(r => r.status === 'completed' && inRange(r.issuedAt));
  const sum = (rows, value) => rows.reduce((n, r) => n + value(r), 0);
  const currency = (key, test) => sum(logs.filter(l => l.currency === key && test(l)), l => l.units ?? Math.round(Number(l.money) * 10000));
  // 现金版直推/团长发的是「消费券 + 抵扣券」两张，按金额统计时要跨币种合计，
  // 只统计消费券会把 40% 那半张漏掉，报表看起来像少发了钱。
  const anyCurrency = test => sum(logs.filter(test), l => l.units ?? Math.round(Number(l.money) * 10000));
  const latest = days.at(-1), latestRound = latest?.roundId && rounds.find(r => r.id === latest.roundId);
  const bucketDates = period === 'quarter' ? [...new Set([range.from.slice(0,7),shanghaiDay(dayStart(range.from)+32*86400000).slice(0,7),range.to.slice(0,7)])] : selected.map(d => d.date);
  const buckets = bucketDates.map(key => {
    const belongs = time => String(time ? shanghaiDay(Date.parse(time)) : '').startsWith(key);
    const bucketDays = selected.filter(d => d.date.startsWith(key));
    const participants = orders.filter(o => belongs(o.paymentAt));
    const future = dayStart(key.length === 7 ? key + '-01' : key) > now;
    return { date: key, status: future ? '未开始' : bucketDays.length ? '已有结日数据' : '暂无已结数据', turnoverUnits: future ? null : bucketDays.length ? sum(bucketDays,d=>d.turnoverUnits) : null, participants: future ? null : new Set(participants.map(o=>o.memberId)).size, drawnGroups: future ? null : draws.filter(d=>belongs(d.executedAt)).length, issuedUnits: future ? null : sum(issued.filter(r=>belongs(r.issuedAt)),r=>r.issuedUnits)+sum(logs.filter(l=>l.type==='group-referral-exchange'&&l.units>0&&belongs(l.postedAt||l.createdAt)),l=>l.units), quotaUnits: bucketDays.at(-1)?.quotaUnits ?? null, consumptionUnits: bucketDays.at(-1)?.consumptionUnits ?? null };
  });
  const closedLogs = logs.filter(l=>end && Date.parse(l.postedAt||l.createdAt)<=Date.parse(end.cutoffAt));
  // 团长激励自 2026-10-31 起登记为 draw-leader；更早的团长流水只有 type=draw，用备注兜底识别。
  const isLeader = l => l.type === 'draw-leader' || (l.type === 'draw' && /团长/.test(l.memo || ''));
  const isDrawReward = l => ['draw', 'draw-leader'].includes(l.type);
  const flowOf = currency => {
    const rows=closedLogs.filter(l=>l.currency===currency), units=l=>l.units??Math.round(Number(l.money)*10000);
    const inflow=rows.filter(l=>units(l)>0);
    const base={ inflowUnits:sum(inflow,units), outflowUnits:-sum(rows.filter(l=>units(l)<0),units) };
    // 消费积分入账按来源拆：中奖（消费券部分3倍）与团长（全团消费券部分6%），冲回同类型反向计入。
    if(currency!=='currency_lmt')return base;
    return { ...base, winnerUnits:sum(inflow.filter(l=>isDrawReward(l)&&!isLeader(l)),units), leaderUnits:sum(inflow.filter(l=>isDrawReward(l)&&isLeader(l)),units) };
  };
  // 团长贡献除营业额外单列「团长激励」：直接取该团开奖实际到账的消费积分流水（type=draw、币种 currency_lmt），
  // 与中奖积分分开，避免把「中奖订单消费券实付（59.4）」误当作团长激励基数（全团消费券 594）。
  const contribution = field => { const map=new Map(); for(const d of draws){const g=store.get('platformLotteryGroups',d.group_id),id=g?.[field]||'unknown',name=field==='leader_id'?store.get('members',id)?.name:store.get('products',id)?.name;const row=map.get(id)||{id,name:name||'来源待补齐',groups:0,turnoverUnits:0,leaderCreditUnits:0};row.groups++;
    // 营业额口径 = 中奖单「抵扣后的支付部分」：v3 消费券实付、v4 现金实收 ×100，金额等价
    row.turnoverUnits+=sum(d.results.filter(r=>r.win==='yes'),r=>{const pay=store.order(r.order_id)?.promotionPayment;return pay?(isCashPromotion(pay)?pay.cashCents*100:pay.consumptionUnits||0):0});
    if(field==='leader_id')row.leaderCreditUnits+=sum(logs.filter(l=>isDrawReward(l)&&isLeader(l)&&(l.units||0)>0&&l.user_id===id&&l.service_ids===d.id),l=>l.units||0);
    map.set(id,row);}return [...map.values()].sort((a,b)=>b.turnoverUnits-a.turnoverUnits); };
  const currentCycle = latest ? { cycleStart: latest.cycleStart, days: latest.cycleDays, units: latest.cycleUnits, previousUnits: latest.previousTurnoverUnits, thresholdUnits: Math.ceil(latest.previousTurnoverUnits * 115 / 100), shortfallUnits: Math.max(0, Math.ceil(latest.previousTurnoverUnits * 115 / 100) - latest.cycleUnits), growth: latest.previousTurnoverUnits ? latest.cycleUnits / latest.previousTurnoverUnits - 1 : null, status: latestRound ? latestRound.status === 'completed' ? '已完成' : '已达标，等待次日00:59发放' : latest.cycleDays < 3 ? '未满三个完整统计日' : '等待营业额增长', roundId: latestRound?.id || '' } : null;
  return {
    ...range, rule: groupVoucherRule(store, now), generatedAt: new Date(now).toISOString(), unit: '消费券统计数值（非现金）', scale: 10000,
    ended: now > dayCutoff(range.to), dataStatus: selected.length ? '已结统计日，未结日不混入' : '暂无已结统计，请启用规则并等待完整统计日',
    summary: { turnoverUnits: sum(selected, d => d.turnoverUnits), participants: new Set(orders.map(o => o.memberId)).size, paidOrders: orders.length, drawnGroups: draws.length, issuedUnits: sum(issued, r => r.issuedUnits)+anyCurrency(l=>l.type==='group-referral-exchange'&&l.units>0), cycleIssuedUnits:sum(issued,r=>r.issuedUnits), instantReferralUnits:anyCurrency(l=>l.type==='group-referral-exchange'&&l.units>0), usedUnits: Math.max(0,-currency('currency_xfq', l => l.units < 0 && l.type!=='group-referral-exchange')), returnedUnits: currency('currency_xfq', l => l.type === 'group-principal' && l.units > 0), quotaUnits: end?.quotaUnits ?? null, consumptionUnits: end?.consumptionUnits ?? null, openingQuotaUnits: start?.quotaUnits ?? null, openingConsumptionUnits: start?.consumptionUnits ?? null, newQuotaUnits: currency('currency_lmt', l => l.units > 0 && isDrawReward(l)), redeemedUnits: -currency('currency_lmt', l => ['group-exchange','group-referral-exchange'].includes(l.type)) },
    currentCycle, buckets,
    instantExchanges: store.all('groupReferralExchanges').filter(r=>inRange(r.executedAt)||r.reversedAt&&inRange(r.reversedAt)).map(r=>({id:r.id,drawId:r.drawId,inviterId:r.inviterId,inviterName:store.get('members',r.inviterId)?.name||r.inviterId,requestedUnits:r.requestedUnits,issuedUnits:r.issuedUnits,unreleasedUnits:r.unreleasedUnits,orders:r.sourceOrders.length,executedAt:r.executedAt,status:r.status})),
    closedFlow: { cutoffAt:end?.cutoffAt||null, consumption:flowOf('currency_xfq'), quota:flowOf('currency_lmt') },
    contributions: { products:contribution('goods_id'), leaders:contribution('leader_id') },
    days: selected.map(({ members, ...d }) => d),
    rounds: rounds.filter(r => r.cycleEnd >= range.from && r.cycleEnd <= range.to || r.status === 'completed' && inRange(r.issuedAt)).map(r => ({ ...r, allocations: r.allocations.map(a => ({ ...a, memberName: store.get('members', a.memberId)?.name || a.memberId })) })),
    pending: { rounds: rounds.filter(r => r.status === 'pending').length, fulfillment: store.orders().filter(o => isActivePromotion(o.promotionPayment) && o.promotionWon && ['shipping', 'receiving'].includes(o.state)).length },
    notes: ['营业额仅计中奖订单消费券实付，返本金、奖励及直推即时兑券不重复计入', '人数在所选完整期间去重，期末积分/券为存量，不累加日余额', '发放按实际到账时间计，周期达标日与次日00:59到账分别记录；直推即时兑换单列', '测试数据与正式数据应使用独立账库；本地环境不代表正式上线']
  };
}
