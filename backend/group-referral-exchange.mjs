import { createHash } from 'node:crypto';
import { fail } from './domain.mjs';
import { accountUnits } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { clawbackTake } from './voucher-clawback.mjs';
import { reservedQuotaUnits } from './points-reservation.mjs';
import { isActivePromotion, isCashPromotion } from './group-promotion.mjs';

// 历史 v3（消费券版）口径：未中奖订单额 0.1%，从推荐人消费积分扣减、等额发消费券。
export const directLoserExchangeRule = Object.freeze({ model:'direct-loser-exchange-v1', orderBps:10, insufficient:'available-only-no-debt', reservationPriority:'cycle-first', relation:'payment-snapshot' });
// 2026-11-26 用户定的现金版直推激励：未中奖会员的**直推上级**拿「订单金额 2%」的券，
// 其中 60% 进消费券、40% 进抵扣券（99 元：2% = 1.98 → 消费券 1.188 + 抵扣券 0.792）。
// 仍从直推者自己的消费积分里扣等额（用户确认「从直推者积分扣」），平台不凭空发钱。
export const cashDirectLoserExchangeRule = Object.freeze({ ...directLoserExchangeRule, orderBps:200, split:{ currency_xfq:6000, currency_cny:4000 } });

const ruleOf = p => isCashPromotion(p) ? cashDirectLoserExchangeRule : directLoserExchangeRule;
// 开关名副其实：只有活动显式开启「推荐权益 = 未中奖直推即时兑换」时才执行。
// 同时校验活动冻结下来的 orderBps 与本版本应发的比例一致，避免用旧比例算新团。
const enabled = p => isActivePromotion(p) && p.referralMode === 'direct' && p.directLoserExchange?.model === directLoserExchangeRule.model && p.directLoserExchange.orderBps === ruleOf(p).orderBps;
// 请求量：v4 向下取整（绝不超发 2%）；v3 沿用历史的四舍五入，存量结清金额不变。
const requested = (pay, policy) => {
  const bps = BigInt(ruleOf(policy).orderBps), total = BigInt(pay.totalUnits);
  const units = isCashPromotion(policy) ? Number(total * bps / 10000n) : Number((total * bps + 5000n) / 10000n);
  if (!Number.isSafeInteger(units) || units < 0) fail('即时兑换数量超限', 409);
  return units;
};
// 发放拆分：v4 按 60% 消费券 / 40% 抵扣券拆，余数归抵扣券（两项之和恒等于总额）。
const splitOf = (policy, units) => {
  if (!isCashPromotion(policy)) return [{ currency: 'currency_xfq', units }];
  const voucherUnits = Math.floor(units * 6000 / 10000);
  return [{ currency: 'currency_xfq', units: voucherUnits }, { currency: 'currency_cny', units: units - voucherUnits }];
};
// 历史回执只有 issuedUnits（单币种 xfq），读的时候补成两币形状。
const issuedSplitOf = receipt => Array.isArray(receipt.issuedSplit) && receipt.issuedSplit.length ? receipt.issuedSplit : [{ currency: 'currency_xfq', units: Number(receipt.issuedUnits) || 0 }];
const held = (store,id) => reservedQuotaUnits(store, id);
function requests(store,payments,policy) {
  return payments.map(({o,pay})=>{
    const member=store.get('members',o.memberId),inviter=pay.inviterId&&store.get('members',pay.inviterId);
    const reason=!pay.inviterId?'no-inviter':!inviter||inviter.id===o.memberId||inviter.status!=='normal'||inviter.tenantId!==member?.tenantId?'inviter-unavailable':'';
    return{orderId:o.id,memberId:o.memberId,inviterId:pay.inviterId||'',requestedUnits:requested(pay,policy),reason};
  });
}
function buckets(rows) {
  const out=new Map();for(const r of rows.filter(r=>!r.reason)){if(!out.has(r.inviterId))out.set(r.inviterId,[]);out.get(r.inviterId).push(r);}return out;
}
// Conservative preflight runs before a random winner is selected, as with the
// existing potential award checks. It never posts or reserves another balance.
export function preflightDirectLoserExchanges(store,group,payments,potentialQuota,reserve) {
  if(!enabled(group.drawPolicy))return;
  for(const [id,rows]of buckets(requests(store,payments,group.drawPolicy))){
    const quota=accountUnits(store.get('members',id).quota||0),available=Math.max(0,quota+potentialQuota(id)-held(store,id));
    const issuedUnits=Math.min(available,rows.reduce((n,r)=>n+r.requestedUnits,0));
    // 现金版要发的是一张消费券 + 一张抵扣券，两种账户都要做上限预检。
    for(const part of splitOf(group.drawPolicy, issuedUnits)) reserve(id, part.currency, part.units);
  }
}
function allocate(total,rows) {
  const denominator=rows.reduce((n,r)=>n+BigInt(r.requestedUnits),0n);
  const out=rows.map(r=>({...r,issuedUnits:denominator?Number(BigInt(total)*BigInt(r.requestedUnits)/denominator):0,remainder:denominator?BigInt(total)*BigInt(r.requestedUnits)%denominator:0n}));
  out.sort((a,b)=>a.remainder===b.remainder?a.orderId.localeCompare(b.orderId):a.remainder>b.remainder?-1:1);
  let rest=total-out.reduce((n,r)=>n+r.issuedUnits,0);for(const r of out)if(rest>0){r.issuedUnits++;rest--;}
  return out.sort((a,b)=>a.orderId.localeCompare(b.orderId)).map(({orderId,memberId,requestedUnits,issuedUnits})=>({orderId,memberId,requestedUnits,issuedUnits}));
}
// Caller owns the same transaction as the draw and its normal postings.
export function settleDirectLoserExchanges(store,group,results,payments,drawId,actor,now=Date.now()) {
  if(!enabled(group.drawPolicy))return [];
  const policy=group.drawPolicy, cash=isCashPromotion(policy);
  const losers=new Map(results.filter(r=>r.win==='no').map(r=>[r.order_id,r])),rows=requests(store,payments.filter(p=>losers.has(p.o.id)),policy),receipts=[];
  for(const row of rows.filter(r=>r.reason))losers.get(row.orderId).referralRelease={requestedUnits:row.requestedUnits,releasedUnits:0,status:'skipped',reason:row.reason};
  for(const [inviterId,source]of buckets(rows)){
    const id='direct-exchange-'+createHash('sha256').update(drawId+'/'+inviterId).digest('hex').slice(0,40),old=store.get('groupReferralExchanges',id),requestedUnits=source.reduce((n,r)=>n+r.requestedUnits,0);
    let receipt=old;
    if(old){
      const signature=items=>JSON.stringify(items.map(r=>[r.orderId,r.requestedUnits]).sort());
      if(old.drawId!==drawId||signature(old.sourceOrders)!==signature(source))fail('即时兑换来源已处理且不一致',409);
    }else{
      const member=store.get('members',inviterId),quotaUnits=accountUnits(member.quota||0),reservedUnits=held(store,inviterId),availableUnits=Math.max(0,quotaUnits-reservedUnits),issuedUnits=Math.min(requestedUnits,availableUnits),postingActor={...actor,postingAt:new Date(now).toISOString()};
      const issuedSplit=issuedUnits?splitOf(policy,issuedUnits):[];
      let debit,credits=[];
      if(issuedUnits){
        debit=postAccountExact(store,inviterId,'currency_lmt',-issuedUnits,'group-referral-exchange',drawId,cash?'未中奖直推：按订单2%扣减消费积分（发消费券+抵扣券）':'未中奖直推：消费积分即时兑换',postingActor);
        credits=issuedSplit.map(part=>postAccountExact(store,inviterId,part.currency,part.units,'group-referral-exchange',drawId,cash?(part.currency==='currency_xfq'?'未中奖直推：订单2%的60%消费券即时到账':'未中奖直推：订单2%的40%抵扣券即时到账'):'未中奖直推：消费券即时到账',postingActor));
      }
      receipt=store.put('groupReferralExchanges',id,{model:directLoserExchangeRule.model,drawId,groupId:group.id,inviterId,requestedUnits,issuedUnits,issuedSplit,unreleasedUnits:requestedUnits-issuedUnits,reservedUnits,availableUnits,sourceOrders:allocate(issuedUnits,source),debitLogId:debit?.id||'',creditLogId:credits[0]?.id||'',creditLogIds:credits.map(c=>c.id),reversedUnits:0,outstandingUnits:0,reversedSplit:[],outstandingSplit:[],status:issuedUnits?'completed':'skipped',reason:issuedUnits<requestedUnits?'insufficient-available-quota':'',executedAt:new Date(now).toISOString(),source:'local'});
    }
    receipts.push(receipt);
    for(const row of receipt.sourceOrders)losers.get(row.orderId).referralRelease={exchangeId:id,requestedUnits:row.requestedUnits,releasedUnits:row.issuedUnits,status:row.issuedUnits===row.requestedUnits?'completed':row.issuedUnits?'partial':'skipped',reason:row.issuedUnits<row.requestedUnits?'insufficient-available-quota':''};
  }
  return receipts;
}
/**
 * 未中奖直推即时兑换的冲回：券与消费积分是**成对科目**，必须同额回收。
 *
 * 现金版一次发的是两张券（消费券 + 抵扣券），追回也要两张一起追；
 * 积分按**实际追回到的券额**恢复，追不回的券不能凭空变成积分。
 * 以前这里是「要么全额追回、要么整批抛错」：只要有一个推荐人把券花光了，整场抽奖的冲回
 * （连同其它所有人的）一起回滚。现在改成追多少记多少 —— 追不全的写 `reversing`，
 * 由统一的自动补追（voucher-clawback.mjs）在会员账户有钱后继续追，不影响其它人。
 */
export function reverseDirectLoserExchanges(store,draw,actor,reason,now=Date.now()) {
  const at=new Date(now).toISOString(),postingActor={...actor,postingAt:at};
  for(const saved of draw.referralExchanges||[]){
    const receipt=store.get('groupReferralExchanges',saved.id);
    if(!receipt||receipt.drawId!==draw.id)fail('即时兑换回执缺失，不能冲回',409);
    if(['reversed','reversing'].includes(receipt.status))continue;
    const issued=issuedSplitOf(receipt),reversed=new Map((receipt.reversedSplit||[]).map(r=>[r.currency,Number(r.units)||0]));
    // 历史回执没有 reversedSplit（只有 reversedUnits）：补成单币种已追回额，避免二次追回。
    if(!reversed.size&&Number(receipt.reversedUnits)>0&&issued.length===1)reversed.set(issued[0].currency,Number(receipt.reversedUnits));
    let takenTotal=0;
    for(const part of issued){
      const want=Math.max(0,part.units-(reversed.get(part.currency)||0));
      if(!want)continue;
      // minUnits=1：兑换数量不一定落在整分上（例如 1.188 券），按实际 units 追回
      const res=clawbackTake(store,{
        memberId:receipt.inviterId,currency:part.currency,serviceId:draw.id,type:'group-referral-exchange',
        units:want,minUnits:1,pointsPerUnit:0,
        note:'未中奖直推即时兑券冲回：'+reason,
        actor:postingActor
      });
      reversed.set(part.currency,(reversed.get(part.currency)||0)+res.taken);
      takenTotal+=res.taken;
    }
    // 积分按实际收回的券额恢复：两张券都收回来了才把 1.98 积分还回去。
    if(takenTotal>0)postAccountExact(store,receipt.inviterId,'currency_lmt',takenTotal,'group-referral-exchange',draw.id,'未中奖直推消费积分恢复：'+reason,postingActor);
    const outstandingSplit=issued.map(part=>({currency:part.currency,units:Math.max(0,part.units-(reversed.get(part.currency)||0))})).filter(part=>part.units>0);
    const outstanding=outstandingSplit.reduce((n,part)=>n+part.units,0),reversedUnits=issued.reduce((n,part)=>n+part.units,0)-outstanding;
    if(outstanding>0)store.audit(actor.subject,'未中奖直推即时兑券未追回，转入待追回：'+(outstanding/10000).toFixed(4)+' 券',receipt.id);
    store.put('groupReferralExchanges',receipt.id,{...receipt,status:outstanding>0?'reversing':'reversed',
      reversedUnits,outstandingUnits:outstanding,reversedSplit:[...reversed].map(([currency,units])=>({currency,units})),outstandingSplit,
      reversedAt:outstanding>0?'':at,reversalReason:reason,recoveredAt:''});
  }
}
