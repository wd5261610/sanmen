import { isSelfOperated, platformMainShopId } from './business-model.mjs';

export function seedPlatform(store) {
  if (store.setting('platformSeedVersion') === 2) return;
  store.transaction(() => {
    const put = (kind,id,data) => { if (!store.get(kind,id,true)) store.put(kind,id,{...data,source:'synthetic',sourceLabel:'虚构结构样本'}); };
    put('platformTenants','local-platform',{name:'本地商城平台',status:'normal'});
    put('platformShops','local-main',{shopname:store.setting('shop').shopname,ownerId:'demo-member',tenantId:'local-platform',status:'normal'});
    put('platformShops','sample-shop',{shopname:'示例团购店',ownerId:'sample-member-a',tenantId:'local-platform',status:'normal'});
    const base={level:'普通会员',status:'normal',tenantId:'local-platform',points:0,quota:0,merchantWallet:0};
    put('members','sample-member-a',{...base,name:'样本会员 A',memberId:'SAMPLE-00001001',inviterId:'demo-member',electronic:150,consumption:20,wallet:100});
    put('members','sample-member-b',{...base,name:'样本会员 B',memberId:'SAMPLE-00001002',inviterId:'sample-member-a',electronic:80,consumption:10});
    for (const member of store.all('members')) if (!member.tenantId || member.quota===undefined || member.merchantWallet===undefined) store.put('members',member.id,{...member,tenantId:member.tenantId||'local-platform',inviterId:member.inviterId||'',quota:member.quota||0,merchantWallet:member.merchantWallet||0});
    for (const product of store.all('products',false)) if (!product.shopId) store.put('products',product.id,{...product,shopId:'local-main'});
    // 自营模式下只保留平台主店：虚构样本店铺一律停用（不删除，切回多商家可恢复）。
    if (isSelfOperated(store)) for (const shop of store.all('platformShops')) if (shop.id !== platformMainShopId && shop.status !== 'hidden') store.put('platformShops', shop.id, { ...shop, status: 'hidden' });
    const product=store.get('products','gift-2000');
    if(product && !store.order('SAMPLE-ORDER-001')) store.saveOrder({id:'SAMPLE-ORDER-001',memberId:'sample-member-a',memberName:'样本会员 A',shopId:'local-main',state:'completed',totalCents:200000,subtotalCents:200000,freightCents:0,items:[{productId:product.id,shopId:'local-main',name:product.name,image:product.image,skuId:'',skuName:'默认',quantity:1,unitCents:200000,subtotalCents:200000}],address:{name:'样本收货人',phone:'演示电话',address:'本地演示地址'},note:'虚构历史订单，仅展示关系；不消耗当前库存',source:'synthetic',sourceLabel:'虚构结构样本',carrier:'演示物流',trackingNo:'SAMPLE-TRACK-001'});
    const currencies=[['currency_cny',150,80],['currency_lmt',0,0],['currency_xfq',20,10],['money',0,0]];
    for(const [currency,a,b] of currencies) for(const [suffix,user_id,money] of [['a','sample-member-a',a],['b','sample-member-b',b]]) put('platformCurrencyLogs',`SAMPLE-${currency}-${suffix}`,{user_id,tenantId:'local-platform',currency,money,before:0,after:money,type:'sys',service_ids:'',memo:'虚构期初样本',note:'样本金额不代表原站会员资产',periods:'',periods_this:''});
    put('platformSettlements','SAMPLE-SETTLE-001',{user_id:'sample-member-a',shop_id:'local-main',goods_id:'gift-2000',order_id:'SAMPLE-ORDER-001',order_no:'SAMPLE-ORDER-001',amount:2000,type:'Order',statusb:'unconfigured',rate:'',day:0,days:0,note:'仅关联样本；结算公式未配置'});
    // 早期原型留下的「八仙乐结构样本」及其孤儿团记录、参团明细已于 2026-11-22 清理，
    // 由 backend/legacy-cleanup.mjs 幂等删除；这里不再写入，避免新库又生成一份。
    put('platformTimeSlots','SAMPLE-SLOT-001',{name:'演示时间段',start_time:'09:00',end_time:'18:00',sort:1,status:'hidden'});
    put('platformPeriods','SAMPLE-PERIOD-001',{periods:1,periods_this:1,pool:0,pool_last:0,status:'unconfigured',note:'仅期数字段样本，期数和团的原站关联未确认'});
    store.setting('platformSeedVersion',2);
  });
}
