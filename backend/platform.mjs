import { platformMenu, platformModules, labels, states, relations } from './platform-schema.mjs';
import { fail } from './domain.mjs';
import { management } from './platform-management.mjs';
import { businessReport } from './business-reports.mjs';
import { supplyChainProductIds } from './fulfillment-rules.mjs';
export function validateOwnership(store,kind,row,id,input=row,actor={}) {
  if(kind==='products') { row.shopId ||= 'local-main'; if(!store.get('platformShops',row.shopId)) fail('所属店铺不存在'); }
  if(kind==='members') {
    const old=store.get('members',id,true);
    // 安置关系与消费股东分红已彻底移除：相关字段在任何写入路径上都不再回写。
    for (const field of ['teamParentId', 'placementParentId', 'lastPlacementApplication', 'dividendTier']) delete row[field];
    if(old) {
      if(!Object.hasOwn(input,'inviterId'))row.inviterId=old.inviterId||'';
      if(old.lastReferralApplication)row.lastReferralApplication=old.lastReferralApplication;
    }
    row.tenantId ||= 'local-platform';
    if(store.all('stores').some(s=>s.ownerMemberId===id&&s.tenantId&&s.tenantId!==row.tenantId))fail('会员仍被同平台的线下门店引用，不能改变平台',409);
    if(!store.get('platformTenants',row.tenantId)) fail('所属平台不存在');
    if(row.memberId && store.all('members').some(m=>m.id!==id && m.memberId===row.memberId)) fail('会员ID已存在',409);
    if(store.all('members').some(m=>m.id!==id&&m.inviterId===id&&m.tenantId!==row.tenantId)||store.all('platformShops').some(s=>s.ownerId===id&&s.tenantId!==row.tenantId))fail('会员仍被同平台的下级或店铺引用，不能改变平台',409);
    for(const field of ['inviterId']) {
      let parent=row[field];const visited=new Set([id]);
      while(parent) { if(visited.has(parent)) fail('会员关系不能形成环路',409);visited.add(parent);const member=store.get('members',parent);if(!member) fail('上级会员不存在'); if(member.tenantId && member.tenantId!==row.tenantId) fail('会员上级必须属于同一平台');parent=member[field]; }
    }
    const from=old?.inviterId||'',to=row.inviterId||'';
    const changed=Boolean(old)&&from!==to;
    if(changed) {
      const reason=input.relationshipReason,confirmed=input.confirmRelationship;
      if(confirmed!==true||typeof reason!=='string'||!reason.trim()||reason.length>1000)fail('修改既有推荐关系须填写更正原因，并单独确认');
      row.lastReferralApplication={previousInviterId:from,inviterId:to,reason:reason.trim(),confirmedBy:actor.subject||'',confirmedAt:new Date().toISOString()};
    }
  }
}
const rowsFor=(store,key,trash=false)=> { const def=platformModules[key]; if(!def) fail('平台板块不存在',404); let rows=def.kind==='orders'?store.orders():def.kind==='audit'?store.db.prepare('SELECT id,actor,action,target,created AS createdAt FROM audit ORDER BY id DESC').all():store.all(def.kind,trash); if(def.currency) rows=rows.filter(r=>r.currency===def.currency);
  // 供应链代发单标记：货由全境云直发，平台端不显示「发货」按钮
  const supplierIds = def.kind==='orders' ? supplyChainProductIds(store) : null;
  return rows.map(row=>({...row,...(def.kind==='promotionRedemptions'?{quotaTotal:row.totalUnits/10000,quotaRedeemed:row.redeemedUnits/10000}:{}),...(supplierIds?{supplier:(row.items||[]).some(i=>supplierIds.has(i.productId))}:{}),shopId:row.shopId||(def.kind==='orders'?'local-main':undefined),sourceLabel:row.source==='synthetic'?'虚构结构样本':'本地联调数据'})); };
const moduleForKind=kind=>Object.entries(platformModules).find(([,v])=>v.kind===kind)?.[0];
function rawRecord(store,kind,id){return kind==='orders'?store.order(id):store.get(kind==='shops'?'platformShops':kind==='tenants'?'platformTenants':kind,id,true);}
export function recordLinks(store,kind,id) {
  if(kind==='platformShops')kind='shops';
  if(kind==='platformTenants')kind='tenants';
  const row=rawRecord(store,kind,id);if(!row)fail('记录不存在',404);
  const links=[];const add=(target,targetId,label,direction='out')=>{if(!targetId)return;const rec=rawRecord(store,target,String(targetId));if(rec)links.push({kind:target,id:rec.id,title:target==='orders'?rec.id:rec.name||rec.shopname||rec.memberName||rec.memberId||rec.id,label,direction,module:target==='platformCurrencyLogs'?Object.entries(platformModules).find(([,v])=>v.currency===rec.currency)?.[0]:moduleForKind(target==='shops'?'platformShops':target)||target});};
  for(const rel of relations.filter(r=>r.from===kind)) {
    if(rel.field==='items[].productId') for(const item of row.items||[]) add('products',item.productId,'订单商品');
    else if(rel.to==='业务来源') { const target={pay:'orders',refund:'orders',reporting_grant:'orders',reporting_refund:'orders',reporting_voucher_grant:'orders',reporting_voucher_refund:'orders',reporting_exchange:'platformReportingExchanges',recharge:'platformRecharges',withdraw:'platformWithdrawals',settlement:'platformSettlements',draw:'platformDraws'}[row.type]; if(target) for(const targetId of String(row.service_ids||'').split(','))add(target,targetId,'业务来源'); }
    else add(rel.to,row[rel.field],labels[rel.field]||rel.field);
  }
  for(const rel of relations.filter(r=>r.to===kind)) {
    const all=rel.from==='orders'?store.orders():store.all(rel.from==='shops'?'platformShops':rel.from);
    for(const candidate of all) { const match=rel.field==='items[].productId'?(candidate.items||[]).some(i=>i.productId===id):candidate[rel.field]===id;if(match)add(rel.from,candidate.id,`关联${labels[rel.field]||rel.field}`,'in'); }
  }
  // service_ids is polymorphic and needs both the source type and identifier.
  const sourceType={orders:'pay',platformSettlements:'settlement'}[kind];
  if(kind==='orders')for(const log of store.all('platformCurrencyLogs').filter(l=>['reporting_grant','reporting_refund','reporting_voucher_grant','reporting_voucher_refund'].includes(l.type)&&l.service_ids===id))add('platformCurrencyLogs',log.id,'赠送权益流水','in');
  if(kind==='platformDraws') { for(const c of row.candidates||[]) {add('members',c.user_id,'开奖参与会员');add('orders',c.order_id,'参与订单');} for(const l of store.all('platformCurrencyLogs').filter(l=>l.type==='draw'&&l.service_ids===id))add('platformCurrencyLogs',l.id,'开奖奖励流水','in'); }
  if(kind==='orders'||kind==='members')for(const d of store.all('platformDraws').filter(d=>d.candidates?.some(c=>(kind==='orders'?c.order_id:c.user_id)===id)))add('platformDraws',d.id,'关联开奖记录','in');
  if(sourceType) for(const log of store.all('platformCurrencyLogs').filter(l=>l.type===sourceType && String(l.service_ids).split(',').includes(id)))add('platformCurrencyLogs',log.id,'关联账户流水','in');
  const unique=[...new Map(links.map(l=>[l.kind+'/'+l.id+'/'+l.label,l])).values()];
  return {kind,row,links:unique};
}
export function platformStats(store) {
  const orders=store.orders().filter(o=>!o.testOrder),products=store.all('products'),members=store.all('members');
  const paid=orders.filter(o=>!['unpaid','cancelled','refunded'].includes(o.state));
  const total=paid.reduce((n,o)=>n+o.totalCents,0)/100;
  const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
  const trend=Array.from({length:7},(_,i)=>{const date=new Date(Date.now()-(6-i)*86400000).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});return {date,amount:paid.filter(o=>new Date(o.createdAt).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'})===date).reduce((n,o)=>n+o.totalCents,0)/100};});
  return {shops:store.all('platformShops').length,goods:products.length,skus:products.reduce((n,p)=>n+(p.skus?.length||1),0),members:members.length,orders:orders.length,total,todayOrders:orders.filter(o=>new Date(o.createdAt).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'})===today).length,syntheticOrders:orders.filter(o=>o.source==='synthetic').length,syntheticMembers:members.filter(m=>m.source==='synthetic').length,counts:{unpaid:orders.filter(o=>o.state==='unpaid').length,shipping:orders.filter(o=>o.state==='shipping'&&o.fulfillment!=='pickup').length,pickup:orders.filter(o=>o.state==='shipping'&&o.fulfillment==='pickup').length,receiving:orders.filter(o=>o.state==='receiving').length,commenting:orders.filter(o=>o.state==='commenting').length,completed:orders.filter(o=>o.state==='completed').length,cancelled:orders.filter(o=>o.state==='cancelled').length},currencyLogs:store.all('platformCurrencyLogs').length,recharges:store.all('platformRecharges').length,settlements:store.all('platformSettlements').length,activities:store.all('platformLotteries').length,trend,recent:orders.slice(0,5),tenants:store.all('platformTenants')};
}
export function handlePlatform(store,parts,url,method,ok,paginate) {
  if(method!=='GET')fail('此接口不可直接写入，请使用管理操作',405);
  if(parts[2]==='schema'){ok({menu:platformMenu,modules:Object.fromEntries(Object.entries(platformModules).map(([key,value])=>[key,{...value,readOnly:!management.schemas[key]&&!['orders','refunds'].includes(key)}])),labels,states,relations,management:{...management,allowAccountAdjustment:store.allowAccountAdjustment===true,allowLocalPaymentRecording:store.allowLocalPaymentRecording===true},sourceScope:'原站监管结构 + 本地平台管理',sourceSkin:'skin-black-blue'});return;}
  if(parts[2]==='stats'){ok(platformStats(store));return;}
  // 营业报表：跨商城订单与门店订单，按日/月/季汇总六板块。现金与券分两层，不可相加。
  if(parts[2]==='business-reports'){ok(businessReport(store,url.searchParams));return;}
  if(parts[2]==='network'){
    const members=store.all('members').map(m=>({id:m.id,name:m.name,memberId:m.memberId,inviterId:m.inviterId||'',level:m.level,memberType:m.memberType||'normal',status:m.status,sourceLabel:m.source==='synthetic'?'虚构结构样本':'本地联调'}));ok({members});return;
  }
  if(parts[2]==='record' && parts[3] && parts[4]) {const allowed=new Set([...Object.values(platformModules).map(m=>m.kind),'shops','tenants']);if(!allowed.has(parts[3]))fail('不支持的关联类型',404);ok(recordLinks(store,parts[3],decodeURIComponent(parts[4])));return;}
  if(parts[2]==='records' && platformModules[parts[3]]){
    let rows=rowsFor(store,parts[3],url.searchParams.get('trash')==='1');const p=url.searchParams;
    if(p.get('member'))rows=rows.filter(r=>(parts[3]==='members'?r.id:r.user_id||r.memberId||r.leader_id||r.ownerId)===p.get('member'));
    if(p.get('shop'))rows=rows.filter(r=>(parts[3]==='shops'?r.id:r.shop_id||r.shopId)===p.get('shop'));
    if(p.get('source'))rows=rows.filter(r=>(r.source||'local')===p.get('source'));
    // 会员类型筛选：没有 memberType 字段的存量会员按普通会员归类
    if(p.get('memberType'))rows=rows.filter(r=>(r.memberType||'normal')===p.get('memberType'));
    const dateOf=r=>r.createdAt?new Date(r.createdAt).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'}):r.date;
    if(p.get('from'))rows=rows.filter(r=>dateOf(r)>=p.get('from'));
    if(p.get('to'))rows=rows.filter(r=>dateOf(r)<=p.get('to'));
    if(parts[3]==='dailyStats') {
      const map=new Map();for(const order of store.orders()){const date=new Date(order.createdAt).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});if(p.get('from') && date<p.get('from') || p.get('to') && date>p.get('to'))continue;const row=map.get(date)||{id:date,date,purchase_bd:0,groupLottery:'',revenue:'',rate:'',expense:'',salaray:'',source:'aggregate',sourceLabel:'本地汇总（含虚构样本）',note:'按本地商品订单汇总；原站收益分配算法待确认'};if(!['unpaid','cancelled','refunded'].includes(order.state))row.purchase_bd+=order.totalCents/100;map.set(date,row);}rows=[...map.values()];
    }
    ok(paginate(rows,p));return;
  }
  fail('平台接口不存在',404);
}
