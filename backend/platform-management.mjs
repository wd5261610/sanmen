import { createHash } from 'node:crypto';
import { schemas, settingSchemas } from './schema.mjs';
import { fail, validate, cents, createOrder, orderAction, preserveProductImages, updateProductSaleSettings } from './domain.mjs';
import { handleRefundAction } from './wechat-refund.mjs';
import { accounts, postAccount, allocatedCents } from './platform-accounts.mjs';
import { validateDrawPolicy, snapshotGroup, validateAutomaticEntry, handleAutomation } from './platform-automation.mjs';
import { snapshotSession, groupProductIds } from './group-sessions.mjs';
import { isPromotion, isActivePromotion } from './group-promotion.mjs';
import { configureGroupVouchers, groupVoucherRule, runGroupVouchers, shanghaiDay } from './group-vouchers.mjs';
import { groupVoucherReport } from './group-reports.mjs';
import { groupOpeningRule, configureGroupOpening, assertGroupOpeningAllowed } from './group-opening-limit.mjs';
import { assertShopAllowed, assertProductShop, businessModelSetting, businessModelLabels, saveBusinessModel, selfOperatedIssues } from './business-model.mjs';
import { memberActivationView, saveMemberActivation } from './member-activation.mjs';
import { consumerAccessView, saveConsumerAccess } from './consumer-access.mjs';
import { referralRuleView, saveReferralRule } from './discover-referral.mjs';
import { applyMemberTypeInput, syncMerchantFromRecord } from './member-types.mjs';
import { validateTemplateItems } from './package-entitlements.mjs';
export { accounts } from './platform-accounts.mjs';

// 安置关系已彻底移除，全系统只保留推荐关系一条关系链。
export const retiredPlacementFields = ['teamParentId', 'placementParentId', 'lastPlacementApplication', 'dividendTier'];
export function stripRetiredPlacement(row) {
  if (!row) return row;
  let changed = false; const next = { ...row };
  for (const key of retiredPlacementFields) if (Object.hasOwn(next, key)) { delete next[key]; changed = true; }
  return changed ? next : row;
}
export function stripRetiredPlacementRecord(store, kind, id) {
  if (kind !== 'members') return;
  const row = store.get(kind, id); const next = stripRetiredPlacement(row);
  if (next !== row) store.put(kind, id, next);
}

const text = (key,label,extra={}) => ({key,label,type:'text',...extra});
const num = (key,label,extra={}) => ({key,label,type:'number',min:0,...extra});
const choice = (key,label,options,extra={}) => ({key,label,type:'select',options,...extra});
const ref = (key,label,reference,required=true) => text(key,label,{reference,required});
const normal = choice('status','状态',{normal:'启用',hidden:'停用'});
const accountOptions = Object.fromEntries(Object.entries(accounts).map(([k,v])=>[k,v[1]]));
// Reporting points are earned from eligible orders, outside ordinary finance/reward forms.
const ordinaryAccountOptions = Object.fromEntries(Object.entries(accountOptions).filter(([key])=>key!=='currency_bdjf'));
const reason = text('reason','操作原因',{required:true,type:'textarea'});
const currency = choice('currency','入账账户',ordinaryAccountOptions);
export const managementSchemas = {
  members: {...schemas.members,fields:schemas.members.fields.filter(f=>!Object.values(accounts).some(([key])=>key===f.key)).map(f=>({...f,...({inviterId:{reference:'members'},tenantId:{reference:'platformTenants'}}[f.key]||{})}))},
  products: {...schemas.products,fields:schemas.products.fields.map(f=>({...f,...({shopId:{reference:'platformShops'},freightId:{reference:'freight'}}[f.key]||{})}))},
  shops: {title:'店铺',kind:'platformShops',fields:[text('shopname','店铺名称',{required:true}),ref('ownerId','店主会员','members'),ref('tenantId','所属平台','platformTenants'),normal]},
  tenants: {title:'平台资料',kind:'platformTenants',fields:[text('name','平台名称',{required:true}),normal]},
  lotteries: {title:'活动',kind:'platformLotteries',fields:[text('name','活动名称',{required:true}),ref('shop_id','所属店铺','platformShops'),choice('type','活动类型',{groupLottery:'拼团活动'}),choice('integraltype','支付账户类型',{currency_cnyxfq:'抵扣券/消费券'}),choice('rangetype','活动范围',{all:'全店商品',goods:'指定商品',category:'指定分类'}),text('range','范围ID（商品或分类）'),num('nums','成团人数',{integer:true,min:2,max:999}),num('days','活动天数',{integer:true,min:1,max:3650}),choice('state','状态',{hidden:'停用',normal:'启用'}),text('note','活动规则说明',{type:'textarea'})]},
  lotteryGroups: {title:'团记录',kind:'platformLotteryGroups',fields:[ref('activity_id','活动','platformLotteries'),ref('goods_id','商品','products'),ref('leader_id','团长','members'),num('need_num','成团人数',{integer:true,min:2,max:999})]},
  lotteryEntries: {title:'参与记录',kind:'platformLotteryEntries',fields:[ref('group_id','团记录','platformLotteryGroups'),ref('user_id','参与会员','members'),ref('order_no','关联订单','orders',false),num('pv','PV'),text('note','参与说明',{type:'textarea'})]},
  timeSlots: {title:'每日拼团时间',kind:'platformTimeSlots',fields:[text('name','名称',{required:true}),text('start_time','开始时间（HH:mm）',{required:true}),text('end_time','结束时间（HH:mm）',{required:true}),num('sort','排序',{integer:true}),normal]},
  periods: {title:'期数',kind:'platformPeriods',fields:[num('periods','期数',{integer:true,min:1}),num('periods_this','期内序号',{integer:true,min:1}),choice('status','状态',{unconfigured:'待配置',normal:'启用',hidden:'停用'}),text('note','规则说明',{type:'textarea'})]},
  settlements: {title:'手工结算记录',kind:'platformSettlements',createOnly:true,fields:[ref('order_id','已付款订单','orders'),ref('goods_id','订单商品','products'),ref('user_id','受益会员','members'),currency,num('amount','结算金额',{min:0.01}),reason]},
  ...Object.fromEntries(Object.entries(schemas).filter(([k])=>!['members','products','withdrawals','groups'].includes(k)))
};
managementSchemas.lotteries.fields.push(choice('automaticDraw','自动开奖',{off:'关闭',full:'满员即开，到期不足人数结束',deadline:'截止时间满员开奖，不足人数结束'}),num('winnerCount','中奖人数',{integer:true,min:1,max:999,default:1}),choice('rewardCurrency','奖励账户',ordinaryAccountOptions),num('winnerReward','每名中奖者奖励',{default:0}),num('loserReward','每名未中奖者奖励',{default:0}));
managementSchemas.lotteries.fields.push(choice('ruleModel','规则模型',{'consumer-promotion-cash-v4':'10单抵扣券与现金促销（当前）','consumer-promotion-v3':'10单抵扣券与消费券促销（历史，仅结清）','uniform-paid-entry':'原固定奖励模型'}),choice('pointsBasis','中奖3倍消费积分基数',{'pending':'待确认',total:'抵扣后的支付部分（现金或消费券）',wallet:'余额支付额（历史）'},{default:'total'}),choice('referralMode','推荐权益',{'pending':'待配置',off:'不发放推荐权益',direct:'未中奖直推即时兑换（未中奖订单2%：消费券+抵扣券）'}),choice('referralElectronicCurrency','推荐抵扣券部分奖励账户（已停发，仅保留历史）',{'pending':'待确认',currency_cny:'抵扣券',currency_lmt:'消费积分'}),choice('referralWalletCurrency','推荐余下部分奖励账户（已停发，仅保留历史）',{currency_cny:'抵扣券',currency_lmt:'消费积分'}),text('startAt','促销开始时间（如2026-10-10T00:00:00+08:00）'),text('endAt','促销结束时间（含时区）'));
export const management = {schemas:managementSchemas,settings:settingSchemas,accounts:accountOptions,mode:'local-management',automaticDraw:true};
managementSchemas.lotteryGroups.fields.push(ref('slot_id','每日拼团时间（可选）','platformTimeSlots',false),text('session_date','场次日期（北京时间）',{type:'date'}),ref('period_id','关联期数（可选）','platformPeriods',false));
const kindFor = module => managementSchemas[module]?.kind || module;
const financialKinds = new Set(['platformSettlements']);
// Retired member accounts: they can no longer be written anywhere, including by admins.
const retiredAccountFields = ['wallet', 'subscription'];
// Reject retired fields before validation strips unknown keys away. Round-tripping an
// unchanged legacy value stays allowed; any real write is refused.
export function rejectRetiredAccounts(input, old) {
  for(const field of retiredAccountFields) {
    if(input?.[field]===undefined) continue;
    if(Number(input[field]||0)!==Number(old?.[field]||0)) fail('会员余额与认购券账户已取消，不能写入',400);
  }
}
export function protectBalances(old,clean) {
  for(const [field] of Object.values(accounts)) {
    if(clean[field]!==undefined && Number(clean[field]||0)!==Number(old?.[field]||0))fail('账户金额请通过总后台「账户调整」操作，不能直接改写');
    clean[field]=old?.[field]||0;
  }
}
const get = (store,kind,id) => kind==='orders'?store.order(id):store.get(kind,id);
function requireRow(store,kind,id) {const row=get(store,kind,id);if(!row)fail('关联资料不存在：'+kind,400);return row;}
function activeMember(store,id) {const m=requireRow(store,'members',id);if(m.status!=='normal')fail('会员已停用',409);return m;}
function version(old,input) {if(!Number.isInteger(input.version)||input.version!==old.version)fail('资料已更新，请刷新后重试',409);}
function requiredReason(input) {if(typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>1000)fail('请填写操作原因（最多1000字）');return input.reason.trim();}
function amount(value) {const n=Number(value);if(!Number.isFinite(n)||n<=0||n>100000000||Math.abs(n*100-Math.round(n*100))>0.00001)fail('金额须大于0，最多两位小数');return Math.round(n*100);}
function canonical(v) {if(Array.isArray(v))return v.map(canonical);if(v && typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));return v;}
function mutation(store,actor,operation,input,fn) {
  requiredReason(input);
  if(typeof input.requestId!=='string'||!/^[a-zA-Z0-9_-]{8,100}$/.test(input.requestId))fail('缺少有效操作编号');
  const digest=createHash('sha256').update(JSON.stringify(canonical({operation,input}))).digest('hex');
  return store.transaction(()=>{
    const previous=store.get('platformOperations',input.requestId);
    if(previous){if(previous.digest!==digest)fail('操作编号已用于其他请求',409);return previous.result;}
    const result=fn();store.put('platformOperations',input.requestId,{digest,result,operation,actor:actor.subject});
    store.audit(actor.subject,operation,JSON.stringify({id:result.id||'',reason:input.reason,amount:input.amount??input.money??'',currency:input.currency||input.mType||''}));return result;
  });
}
function groupCount(store,id) {const group=store.get('platformLotteryGroups',id);if(group)store.put('platformLotteryGroups',id,{...group,join_num:store.all('platformLotteryEntries').filter(e=>e.group_id===id).length});}
function checkRefs(store,kind,row,id,old) {
  if(kind==='platformShops') {const owner=requireRow(store,'members',row.ownerId);requireRow(store,'platformTenants',row.tenantId);if(owner.tenantId!==row.tenantId)fail('店主与店铺必须属于同一平台');assertShopAllowed(store,row,old);}
  // 先确认店铺存在再判经营模式：否则「填错店铺」会被报成「自营模式不允许」，让人查错方向
  if(kind==='products') { if(row.shopId) requireRow(store,'platformShops',row.shopId); assertProductShop(store,row,old); }
  if(kind==='platformLotteries') {requireRow(store,'platformShops',row.shop_id);if(row.rangetype==='goods'){const p=requireRow(store,'products',row.range);if(p.shopId!==row.shop_id)fail('指定商品不属于活动店铺');}if(row.rangetype==='category')requireRow(store,'categories',row.range);validateDrawPolicy(row,{legacy:Boolean(old)});if(old&&store.all('platformLotteryGroups').some(g=>g.activity_id===id)&&row.shop_id!==old.shop_id)fail('已有团引用，不能改变活动店铺',409);}
  if(kind==='platformLotteryGroups') {
    const a=requireRow(store,'platformLotteries',row.activity_id),p=requireRow(store,'products',row.goods_id),leader=activeMember(store,row.leader_id),s=requireRow(store,'platformShops',a.shop_id);
    if(p.shopId!==a.shop_id||leader.tenantId!==s.tenantId)fail('团商品、团长与活动店铺归属不一致');
    if(a.rangetype==='goods' && a.range!==p.id)fail('商品不在活动范围内');
    if(a.rangetype==='category'&&p.categoryId!==a.range)fail('商品不在活动分类范围内');
    if(old && (old.status!=='running'||store.all('platformLotteryEntries').some(e=>e.group_id===id) && ['activity_id','goods_id','leader_id'].some(k=>old[k]!==row[k])))fail('已有参与记录或已结束的团不能改变关联',409);
    row.shop_id=a.shop_id;row.join_num=old?.join_num||0;row.status=old?.status||'running';if(row.need_num<row.join_num)fail('成团人数不能小于已参团人数');
    if(!old)snapshotGroup(store,row,a,null);else if(old.drawPolicy)snapshotGroup(store,row,a,old);
    snapshotSession(store,row,old);
    if (isPromotion(row.drawPolicy)) row.expiresAt = new Date(Math.min(Date.parse(row.expiresAt), Date.parse(row.drawPolicy.endsAt))).toISOString();
    if(!old&&!store.get('platformLotteryGroups',id,true))row.openingDay=assertGroupOpeningAllowed(store,row.leader_id).date;
    else if(old?.openingDay)row.openingDay=old.openingDay;
  }
  if(kind==='platformLotteryEntries') {
    const g=requireRow(store,'platformLotteryGroups',row.group_id),m=activeMember(store,row.user_id),shop=requireRow(store,'platformShops',g.shop_id);
    if(g.status!=='running')fail('团已结束，不能修改参与记录',409);
    if(old && old.group_id!==row.group_id)fail('参与记录不能转移到另一个团');
    if(m.tenantId!==shop.tenantId)fail('参与会员不属于团所在平台');
    const entries=store.all('platformLotteryEntries').filter(e=>e.group_id===g.id&&e.id!==id);
    if(!isPromotion(g.drawPolicy)&&entries.some(e=>e.user_id===row.user_id))fail('会员已在该团参与',409);if(entries.length>=g.need_num)fail('参团名额已满',409);
    if(row.order_no){const o=requireRow(store,'orders',row.order_no);if(o.memberId!==m.id||!o.items.some(i=>i.productId===g.goods_id)||['unpaid','cancelled','refunded'].includes(o.state))fail('关联订单须为该会员已付款的团商品订单');}
    validateAutomaticEntry(store,g,row,id);
    Object.assign(row,{activity_id:g.activity_id,goods_id:g.goods_id,role:m.id===g.leader_id?'leader':'join',status:'pending',win:old?.win||'unconfigured'});
  }
  if(kind==='platformTimeSlots') {
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(row.start_time)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(row.end_time)||row.end_time<=row.start_time)fail('时间段必须为同日 HH:mm，结束晚于开始');
    if(row.status==='normal' && store.all(kind).some(s=>s.id!==id&&s.status==='normal'&&row.start_time<s.end_time&&row.end_time>s.start_time))fail('启用的时间段不能重叠',409);
  }
  if(kind==='platformPeriods' && store.all(kind).some(p=>p.id!==id&&p.periods===row.periods&&p.periods_this===row.periods_this))fail('期数与期内序号已存在',409);
  // 套餐模板的权益明细：写错会导致「付了钱一张券都不发」，必须在保存时挡下来
  if(kind==='packageTemplates'){const errors=validateTemplateItems(row,store.all('packageVenues'));if(errors.length)fail('权益明细有误：'+errors.join('；'));}
  if(kind==='products'&&old){const used=store.orders().filter(o=>['unpaid','shipping','group_pending'].includes(o.state)).flatMap(o=>o.items).filter(i=>i.productId===id);if(used.some(i=>i.skuId&&!row.skus.some(s=>s.id===i.skuId))||used.length&&(old.shopId!==row.shopId||Boolean(old.skus?.length)!==Boolean(row.skus.length)))fail('未完成订单使用的规格、库存模式或店铺不能改变',409);}
  for(const f of schemas[kind]?.fields||[])if(['productId','freightId','categoryId'].includes(f.key)&&row[f.key])requireRow(store,f.key==='productId'?'products':f.key==='freightId'?'freight':'categories',row[f.key]);
}
export function validateRemoval(store,kind,id) {
  const inRows=(k,p)=>store.all(k).some(p);
  // 会员账户上还有钱时不能进回收站：回收站里余额既不在对账口径内、也没被收回，
  // 一旦点「恢复」就会凭空多出权益（总账号没有对应负债）。先结清，或改用停用。
  if(kind==='members'){
    const m=requireRow(store,kind,id);
    const kept=Object.values(accounts).filter(([field])=>Number(m[field]||0)!==0).map(([,label])=>label);
    if(kept.length)fail('会员账户仍有'+kept.join('、')+'余额，请先结清或改用「停用」',409);
  }
  if(kind==='members' && (inRows('stores',r=>r.ownerMemberId===id)||inRows('offlineMerchantAccounts',r=>r.ownerMemberId===id)||inRows('offlineMerchantSettlements',r=>r.ownerMemberId===id)))fail('会员已有门店经营资金归属，请使用停用',409);
  if(kind==='stores' && (inRows('offlineProducts',r=>r.storeId===id)||inRows('offlineOrders',r=>r.storeId===id)||inRows('offlineMerchantAccounts',r=>r.storeId===id)))fail('门店已有商品、订单或资金引用，请使用停用',409);
  if(kind==='members' && ['memberRequests','memberAddresses','memberStoreFollows','reviews','memberDrafts','memberUploads'].some(k=>inRows(k,r=>r.memberId===id)))fail('会员已有消费者业务引用，请使用停用',409);
  if(kind==='members' && (store.orders(id).length||inRows('members',r=>r.inviterId===id)||inRows('platformShops',r=>r.ownerId===id)||['platformCurrencyLogs','platformRecharges','platformWithdrawals','platformSettlements','platformLotteryEntries'].some(k=>inRows(k,r=>r.user_id===id))||inRows('platformLotteryGroups',r=>r.leader_id===id)))fail('会员已有业务或下级引用，请使用停用',409);
  if(kind==='platformShops'&&(inRows('products',r=>r.shopId===id)||store.orders().some(o=>o.shopId===id)||inRows('platformLotteries',r=>r.shop_id===id)))fail('店铺已有商品或业务引用，请使用停用',409);
  if(kind==='platformTenants'&&(inRows('members',r=>r.tenantId===id)||inRows('platformShops',r=>r.tenantId===id)))fail('平台已有会员或店铺引用，请使用停用',409);
  if(kind==='products'&&(store.orders().some(o=>['unpaid','shipping','group_pending'].includes(o.state)&&o.items.some(i=>i.productId===id))||inRows('platformLotteryGroups',r=>r.goods_id===id)))fail('商品正在被订单或团引用，请下架',409);
  if(kind==='platformLotteries'&&inRows('platformLotteryGroups',r=>r.activity_id===id))fail('活动已有团引用，请停用',409);
  if(['platformTimeSlots','platformPeriods'].includes(kind)&&inRows('platformLotteryGroups',r=>r[kind==='platformTimeSlots'?'slot_id':'period_id']===id))fail('已有团引用，请使用停用',409);
  if(kind==='platformLotteryGroups'&&(inRows('platformLotteryEntries',r=>r.group_id===id)||requireRow(store,kind,id).drawPolicy))fail('团已有参与记录或冻结的自动规则，不能回收',409);
  if(kind==='platformLotteryEntries'){const e=requireRow(store,kind,id);if(requireRow(store,'platformLotteryGroups',e.group_id).status!=='running')fail('团已结束，不能移除参与记录',409);}
  if(kind==='freight'&&inRows('products',r=>r.freightId===id))fail('运费模板已被商品引用',409);
  // 核销点被核销账号绑着时不能删：删了会出现「账号还在、场所没了」的悬空权限，
  // 合作方登录后既核不了券，平台也说不清是谁。
  if(kind==='packageVenues'&&inRows('entitlementRedemptions',r=>r.venueId===id))fail('该核销点已有核销记录，不能删除；如需停用请把状态改为「停用」',409);
  if(kind==='packageVenues'&&store.identities().some(r=>r.role==='venue'&&store.identityVenue(r.username)===id))fail('该核销点还有核销账号在用，请先停用或解绑这些账号',409);
  // 模板被商品引用时不能删，否则商品会退回「默认模板」，新订单的券张数会悄悄变回 4 张。
  if(kind==='packageTemplates'&&inRows('products',r=>r.packageTemplateId===id))fail('该套餐模板正被商品使用，请先给商品换绑其他模板',409);
}
export function createFinance(store,module,input,actor) {
  const clean=validate(module,input,managementSchemas[module]),kind=kindFor(module),id=store.id(module+'-');
  return mutation(store,actor,'新增'+managementSchemas[module].title,input,()=>{
    activeMember(store,clean.user_id);const value=amount(clean.amount);
    if(module==='settlements') {
      const o=requireRow(store,'orders',clean.order_id);if(o.promotionPayment)fail('促销订单按拼团规则结算，不能叠加普通手工结算',409);if(['unpaid','cancelled','refunded'].includes(o.state)||o.source==='synthetic')fail('只能结算本地已付款订单',409);
      if(!o.items.some(i=>i.productId===clean.goods_id))fail('商品不在订单中');if(value>o.totalCents)fail('结算金额不能超过订单金额');
      Object.assign(clean,{shop_id:o.shopId,type:'Sys',statusb:'pending',day:0,days:0,mode:'manual',note:input.reason});
    }
    return store.put(kind,id,{...clean,source:'local',createdBy:actor.subject});
  });
}
function financeAction(store,module,id,action,input,actor) {
  return mutation(store,actor,managementSchemas[module].title+'：'+action,input,()=>{
    const kind=kindFor(module),r=requireRow(store,kind,id);version(r,input);if(r.source==='synthetic')fail('历史结构样本不能执行资金操作',409);
    if(module==='settlements'&&r.mode==='automatic-dividend'&&action==='execute')fail('历史分红仅支持查询和冲回，不能继续发放',410);
    if(module==='settlements') {
      if(action==='reject'&&r.statusb==='pending')r.statusb='rejected';
      else if(action==='reverse'&&r.statusb==='completed'){postAccount(store,r.user_id,r.currency,-amount(r.amount),'settlement',id,'结算冲回：'+input.reason,actor);r.statusb='reversed';r.reversedAt=new Date().toISOString();if(r.automationJobId){const job=store.get('platformAutomationJobs',r.automationJobId);if(job)store.put('platformAutomationJobs',job.id,{...job,status:'reversed',note:'分红已冲回，不重复发放',lastAt:r.reversedAt});}}
      else if(action==='execute'&&r.statusb==='pending') {
        const o=requireRow(store,'orders',r.order_id);if(['unpaid','cancelled','refunded'].includes(o.state))fail('订单已取消或退款，不能结算',409);
        const sum=allocatedCents(store,o.id);if(sum+amount(r.amount)>o.totalCents)fail('累计结算与开奖奖励超过订单金额',409);
        postAccount(store,r.user_id,r.currency,amount(r.amount),'settlement',id,input.reason,actor);r.statusb='completed';r.executedAt=new Date().toISOString();
      } else fail('当前结算状态不允许操作',409);
    }
    r.reviewReason=input.reason;r.reviewBy=actor.subject;return store.put(kind,id,r);
  });
}
export async function handleManagement(store,parts,method,input,actor,ok,ownership) {
  if(method!=='GET'&&(!input||typeof input!=='object'||Array.isArray(input)))fail('请求资料格式不正确');
  if(handleAutomation(store,parts,method,input,actor,ok))return true;
  const area=parts[2],module=parts[3],id=parts[4],action=parts[5];
  if(area==='group-opening-rule') {
    if(method==='GET'){ok(groupOpeningRule(store));return true;}
    if(method==='POST'){ok(configureGroupOpening(store,input,actor));return true;}
  }
  if(area==='group-vouchers') {
    if(method==='GET'&&module==='rule'){ok(groupVoucherRule(store));return true;}
    if(method==='PUT'&&module==='rule'){ok(configureGroupVouchers(store,input,actor));return true;}
    if(method==='GET'&&module==='reports'){ok(groupVoucherReport(store,{period:input.period||'day',date:input.date||shanghaiDay(Date.now())}));return true;}
    if(method==='POST'&&module==='run'){ok(runGroupVouchers(store,{actor}));return true;}
    fail('不支持的拼团发放操作',405);
  }
  if(area==='group-overview'&&method==='GET') {
    const rows=store.all('platformLotteryGroups').filter(g=>g.source!=='synthetic'&&(groupProductIds.includes(g.goods_id)||isActivePromotion(g.drawPolicy)));
    ok({rows,product:store.get('products','group-toothbrush'),running:rows.filter(g=>g.status==='running').length,drawn:rows.filter(g=>g.status==='drawn').length,failed:rows.filter(g=>g.status==='failed').length,retries:store.all('platformAutomationJobs').filter(j=>j.type==='draw'&&j.status==='retry'&&rows.some(g=>g.id===j.target_id)).length});return true;
  }
  if(area==='options'&&method==='GET') {
    const kinds=new Set(['members','products','platformShops','platformTenants','platformLotteries','platformLotteryGroups','platformTimeSlots','platformPeriods','orders','freight','categories']);
    if(!kinds.has(module))fail('无效参考类型');ok(module==='orders'?store.orders():store.all(module));return true;
  }
  if(area==='adjust'&&method==='POST'){if(store.allowAccountAdjustment!==true)fail('正式运行已关闭手工账户调整',403);ok(mutation(store,actor,'账户调整',input,()=>{const n=amount(input.amount);if(!['credit','debit'].includes(input.direction))fail('请选择增加或扣减');return postAccount(store,input.user_id,input.currency,input.direction==='credit'?n:-n,'sys',input.requestId,input.reason,actor);}));return true;}
  if(area==='settings'&&Object.hasOwn(settingSchemas,module)) {
    if(method==='GET'){ok(store.setting(module));return true;}
    if(method==='PUT'){ok(store.transaction(()=>{const old=store.setting(module),hash=createHash('sha256').update(JSON.stringify(old)).digest('hex');if(input.revision!==hash)fail('设置已更新，请刷新后重试',409);const clean=validate(module,input,settingSchemas[module]);store.setting(module,clean);if(module==='shop'){const s=store.get('platformShops','local-main');if(s)store.put('platformShops',s.id,{...s,shopname:clean.shopname,status:clean.businessStatus==='open'?'normal':'hidden'});}store.audit(actor.subject,'平台更新设置',module);return clean;}));return true;}
  }
  if(area==='settings-revision'&&Object.hasOwn(settingSchemas,module)&&method==='GET'){ok({revision:createHash('sha256').update(JSON.stringify(store.setting(module))).digest('hex')});return true;}
  if(area==='business-model') {
    if(method==='GET'){ok({...businessModelSetting(store),labels:businessModelLabels,issues:selfOperatedIssues(store)});return true;}
    if(method==='PUT'){ok(saveBusinessModel(store,input,actor));return true;}
    fail('不支持的经营模式操作',405);
  }
  // 会员准入：提审期间临时放开「注册即激活」，让审核员能走完下单流程；通过后切回仅邀请激活。
  if(area==='member-activation') {
    if(method==='GET'){ok(memberActivationView(store));return true;}
    if(method==='PUT'){ok(saveMemberActivation(store,input,actor));return true;}
    fail('不支持的会员准入操作',405);
  }
  // 消费准入：决定未激活会员（pending）能不能直接下单。默认 members-only，切 open 即放开。
  // 与 member-activation 的区别：那个只管「注册那一刻」，这个管「已经 pending 的人」。
  if(area==='consumer-access') {
    if(method==='GET'){ok(consumerAccessView(store));return true;}
    if(method==='PUT'){ok(saveConsumerAccess(store,input,actor));return true;}
    fail('不支持的消费准入操作',405);
  }
  // 好物优选分账规则：直推/间推/平台比例写死，只开放「间推解锁门槛」一项（调 0 = 关闭）。
  if(area==='referral-rule') {
    if(method==='GET'){ok(referralRuleView(store));return true;}
    if(method==='PUT'){ok(saveReferralRule(store,input,actor));return true;}
    fail('不支持的分账规则操作',405);
  }
  if(area==='orders'&&method==='POST') {
    if(!module){const m=activeMember(store,input.memberId);ok(createOrder(store,m.id,input));return true;}
    if(id){const o=requireRow(store,'orders',module);if(o.source==='synthetic')fail('历史结构样本不可执行订单业务',409);ok(orderAction(store,module,id,input,actor));return true;}
  }
  if(area==='refunds'&&module&&id&&method==='POST'){const r=requireRow(store,'refunds',module),o=requireRow(store,'orders',r.orderId);if(o.source==='synthetic')fail('历史结构样本不可执行售后',409);if(id==='approve'&&store.all('platformSettlements').some(s=>s.order_id===o.id&&s.statusb==='completed'))fail('订单已有结算入账，请先冲回对应的手工结算',409);ok(await handleRefundAction(store,module,id,actor,input||{}));return true;}
  if(area==='entities'&&Object.hasOwn(managementSchemas,module)) {
    const schema=managementSchemas[module],kind=kindFor(module);
    if (module === 'products' && method === 'POST' && id && action === 'sale-settings') { ok(updateProductSaleSettings(store, id, input, actor)); return true; }
    if(financialKinds.has(kind)){if(method==='POST'&&!id){ok(createFinance(store,module,input,actor));return true;}if(method==='POST'&&id&&action){ok(financeAction(store,module,id,action,input,actor));return true;}fail('财务记录须通过业务动作处理，不能直接改写',405);}
    if(method==='GET'&&id){ok(requireRow(store,kind,id));return true;}
    if((method==='POST'&&!id)||(method==='PUT'&&id&&!action)){
      ok(store.transaction(()=>{const old=id?requireRow(store,kind,id):null;if(old)version(old,input);const key=id||store.id(module+'-'),clean=validate(kind,kind==='products'?{...(old?preserveProductImages(input,old):input),id:key}:input,schema);if(kind==='members')protectBalances(old,clean);if(kind==='memberRequests'&&old){for(const k of ['memberId','orderId','digest','details'])if(old[k]!==undefined)clean[k]=old[k];}ownership(store,kind,clean,key,input,actor);checkRefs(store,kind,clean,key,old);
        let row=store.put(kind,key,{...old,...clean,source:old?.source||'local'},old?.version);if(kind==='platformLotteryEntries')groupCount(store,row.group_id);if(kind==='platformShops'&&key==='local-main')store.setting('shop',{...store.setting('shop'),shopname:row.shopname,businessStatus:old?.status===row.status?store.setting('shop').businessStatus:row.status==='normal'?'open':'closed'});
        // 会员身份：表单改了类型按手动设置走（留痕），没改则不动；再按名下经营载体重算一次自动判定
        if(kind==='members')row=applyMemberTypeInput(store,key,{...clean,reason:input.reason},old,actor)||row;
        syncMerchantFromRecord(store,kind,row,{actor:actor.subject});
        store.audit(actor.subject,kind==='members'&&clean.lastReferralApplication&&clean.inviterId!==(old?.inviterId||'')?'会员推荐关系更正：'+clean.lastReferralApplication.reason:old?'平台修改资料':'平台新增资料',kind+'/'+key);return row;}));return true;
    }
    if(method==='DELETE'&&id || method==='POST'&&id&&action==='restore') {
      ok(store.transaction(()=>{const old=store.get(kind,id,true);if(!old)fail('资料不存在',404);version(old,input);const restoring=action==='restore';if(old.deleted!==restoring)fail('资料回收状态已改变',409);if(!restoring)validateRemoval(store,kind,id);else{ownership(store,kind,old,id);checkRefs(store,kind,old,id,null);}store.remove(kind,id,!restoring);if(restoring)stripRetiredPlacementRecord(store,kind,id);if(kind==='platformLotteryEntries')groupCount(store,old.group_id);store.audit(actor.subject,restoring?'平台恢复资料':'平台移入回收站',kind+'/'+id);return store.get(kind,id,true);}));return true;
    }
    if(method==='POST'&&id&&action==='close'&&module==='lotteryGroups'){ok(store.transaction(()=>{const g=requireRow(store,kind,id);version(g,input);requiredReason(input);if(g.drawPolicy)fail('自动团按冻结规则结束或开奖，请在自动任务中检查执行',409);if(g.status!=='running'||!['success','failed'].includes(input.status))fail('团状态不允许此操作',409);if(input.status==='success'&&g.join_num<g.need_num)fail('参团人数不足，不能标记成团',409);const r=store.put(kind,id,{...g,status:input.status,note:input.reason});store.audit(actor.subject,'结束团（不开奖）',id);return r;}));return true;}
  }
  return false;
}

export function createMemberPromotionGroup(store, key, memberId, input, actor) {
  return store.transaction(() => {
    const id = 'member-group-' + key, old = store.get('platformLotteryGroups', id);
    if (old) { if (old.leader_id !== memberId || old.activity_id !== input.activityId || old.goods_id !== input.productId) fail('开团编号已用于其它请求', 409); return old; }
    const clean = validate('platformLotteryGroups', { activity_id: input.activityId, goods_id: input.productId, leader_id: memberId, need_num: 10 }, managementSchemas.lotteryGroups);
    checkRefs(store, 'platformLotteryGroups', clean, id, null);
    const row = store.put('platformLotteryGroups', id, { ...clean, source: 'local' });
    store.audit(actor.subject, '会员自助开团', id); return row;
  });
}
