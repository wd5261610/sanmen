// 消费积分（currency_lmt）的「周期预留优先」口径。
//
// 背景：消费积分有两条出账通道，二者都会扣减同一份积分余额——
//   ① 全平台周期发行（group-vouchers.mjs）：最短 3 个统计日 + 营业额较上期增长 ≥15%
//      才形成轮次；23:59 定快照，次日 00:59 发放；按「个人未兑积分 ÷ 全平台未兑积分」
//      分配，每发 1 消费券扣 1 消费积分。
//   ② 即时兑换（拼团未中奖直推兑换、好物优选 A 层权益转换）。
//
// 轮次一旦形成即为 pending 状态，其 allocations 就是对会员积分的**预留**。
// 即时兑换必须让位于预留份额，否则到期发放时会撞上
// 「消费积分预留需要核对」的校验，或直接造成超兑。
//
// 本模块不依赖任何其它模块，供 group-vouchers / group-referral-exchange /
// discover-referral 三方共用，避免同一口径出现多份实现而漂移。
export function reservedQuotaUnits(store, memberId) {
  return store.all('groupVoucherRounds')
    .filter(round => round.status === 'pending')
    .flatMap(round => round.allocations || [])
    .filter(row => row.memberId === memberId)
    .reduce((total, row) => total + row.units, 0);
}
