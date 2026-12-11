export const platformMenu = [
  { title: '总控制台', items: [['dashboard', '总控制台']] },
  { title: '商城管理平台', items: [['overview', '中台管理']] },
  { title: '会员管理', items: [['members', '会员管理'], ['network', '网络图']] },
  { title: '财务管理', items: [['businessReports', '营业报表'], ['dailyStats', '每日统计'], ['currencyCny', '抵扣券账单'], ['currencyLmt', '消费积分账单'], ['currencyXfq', '消费券账单'], ['moneyLogs', '资金账单']] },
  { title: '订单管理', items: [['orders', '商品订单'], ['settlements', '结算订单']] },
  { title: '活动管理', items: [['lotteries', '活动管理(拼团抽奖)'], ['lotteryGroups', '活动列表'], ['lotteryEntries', '活动明细'], ['timeSlots', '每日拼团时间'], ['periods', '期数管理']] },
  { title: '结构与关联', local: true, items: [['relations', '数据关系'], ['shops', '店铺样本'], ['products', '商品与规格']] }
];
platformMenu[6].title='平台管理';
platformMenu[6].items=[['shops','店铺管理'],['tenants','平台资料'],['products','商品与规格'],['refunds','售后处理'],['audit','操作日志'],['relations','数据关系']];
platformMenu.push({title:'商城配置',local:true,items:[['categories','类目'],['pages','店铺装修'],['stores','线下门店'],['services','便民服务'],['announcements','公告'],['activitySettings','活动公示'],['freight','运费模板'],['coupons','优惠券'],['groupProducts','拼团商品'],['videos','种草内容'],['reviews','评论'],['shopSettings','商城资料'],['configSettings','物流与展示配置'],['suixingpay','支付配置'],['referralRule','好物优选分账']]});
export const labels = { paymentRatio:'支付比例', id:'ID', name:'名称', memberId:'会员ID', inviterId:'邀请人', tenantId:'平台', level:'会员等级', memberType:'会员类型', electronic:'抵扣券', electronicBarter:'易货专用券', electronicGeneral:'通用抵扣券', consumption:'消费券', points:'积分', status:'状态', createdAt:'创建时间', updatedAt:'更新时间', memberName:'会员', memberIdRef:'会员', user_id:'用户', shopId:'所属商家', shop_id:'店铺', productId:'商品', goods_id:'商品', activity_id:'活动', group_id:'团记录', leader_id:'团长', userId:'会员', orderId:'订单', order_id:'订单', order_no:'订单号', type:'业务类型', service_ids:'业务ID', money:'变更金额', before:'变更前余额', after:'变更后余额', memo:'备注', note:'说明', amount:'金额', total:'订单金额', state:'订单状态', paytype:'支付方式', payamount:'实付金额', trade_no:'交易号', orderid:'交易编号', paymentAt:'付款时间', shippingAt:'发货时间', carrier:'快递公司', trackingNo:'快递号', currency:'账户类型', handingfee:'手续费', taxes:'税费', mType:'资金类型', bank_name:'银行/类型', account:'账号', account_type:'账户类型', need_num:'成团人数', join_num:'参团人数', role:'参与角色', win:'中奖标志', pv:'PV', start_time:'开始时间', end_time:'结束时间', sort:'排序', periods:'期数', periods_this:'期内序号', pool:'本期池记录值', pool_last:'上期池记录值', rangetype:'活动范围', range:'范围ID', integraltype:'支付账户类型', nums:'人数档位', days:'天数', rate:'比率', statusb:'结算状态', day:'已结算天数', result:'结果记录值', lmt:'算力记录值', teamSize:'成团人数', image:'图片', stock:'库存', memberPrice:'会员价', category:'类目', sourceLabel:'数据来源', date:'日期', purchase_bd:'今日业绩', groupLottery:'拼团业绩', expense:'静态记录值', salaray:'动态记录值', revenue:'昨日总业绩',  currency_cny:'抵扣券', currency_lmt:'消费积分', currency_xfq:'消费券', moneyAccount:'商家余额', shopname:'店铺名称', ownerId:'店主会员', recordCount:'记录数', skuCount:'规格数', version:'版本', localOnly:'本地记录', settlementId:'结算', link:'关联' };
export const states = { normal:'正常', hidden:'隐藏', unpaid:'待支付', shipping:'待发货', receiving:'待收货', commenting:'待评论', completed:'已完成', cancelled:'已取消', refunded:'已退款', created:'已创建', pending:'待处理', refunding:'退款处理中', paid:'已支付', expired:'已过期', refund:'已退款', rejected:'已拒绝', successed:'已完成', waitPayment:'待打款', failPayment:'打款失败', running:'进行中', success:'已成团', failed:'未成团', leader:'团长', join:'参团', pay:'商品交易', recharge:'充值', withdraw:'提现', sys:'系统业务', mem:'会员业务', groupLottery:'拼团抽奖', Order:'商品订单', OrderSync:'结算订单', Sys:'系统业务', synthetic:'虚构样本', local:'本地联调', all:'全部商品', goods:'指定商品', category:'指定分类', currency_cnybd:'抵扣券/余额', currency_cnyxfq:'抵扣券/消费券', unconfigured:'待配置' };
states.aggregate = '本地汇总（含虚构样本）';
labels.source = '样本类型';
labels.quota = '消费积分';
labels.merchantWallet = '商家余额';
labels.contact = '联系方式';
labels.reply = '回复内容';
const module = (title,kind,columns,source,extra={})=>({ title, kind, columns, source, readOnly:true, ...extra });
const currencyColumns=['id','user_id','tenantId','money','before','after','type','service_ids','memo','createdAt'];
export const platformModules = {
  members: module('会员管理','members',['id','memberId','memberType','name','inviterId','level','merchantWallet','quota','electronic','electronicBarter','electronicGeneral','consumption','points','status'],'user/user'),
  currencyCny: module('抵扣券账单','platformCurrencyLogs',currencyColumns,'wanlshop/currencycny',{currency:'currency_cny'}),
  currencyLmt: module('消费积分账单','platformCurrencyLogs',currencyColumns,'wanlshop/currencylmt',{currency:'currency_lmt'}),
  currencyXfq: module('消费券账单','platformCurrencyLogs',[...currencyColumns.slice(0,-1),'periods','periods_this','createdAt'],'wanlshop/currencyxfq',{currency:'currency_xfq'}),
  moneyLogs: module('资金账单','platformCurrencyLogs',currencyColumns,'wanlshop/money',{currency:'money'}),
  orders: module('商品订单','orders',['id','memberId','shopId','total','state','trackingNo','createdAt'],'wanlshop/order'),
  settlements: module('结算订单','platformSettlements',['id','user_id','type','shop_id','goods_id','order_id','amount','statusb','rate','day','days','createdAt'],'wanlshop/order_sync/index'),
  dailyStats: module('每日统计','platformDailyStats',['date','purchase_bd','groupLottery','revenue','rate','expense','salaray','note'],'settletime/settletime'),
  lotteries: module('活动管理(拼团抽奖)','platformLotteries',['id','name','shop_id','type','integraltype','rangetype','range','nums','days','state'],'wanlshop/activity/activity'),
  lotteryGroups: module('活动列表','platformLotteryGroups',['id','activity_id','shop_id','goods_id','leader_id','need_num','join_num','status'],'wanlshop/activity/activity_group'),
  lotteryEntries: module('活动明细','platformLotteryEntries',['id','activity_id','group_id','goods_id','user_id','role','win','pv','order_no','status'],'wanlshop/activity/activity_group_log'),
  timeSlots: module('每日拼团时间','platformTimeSlots',['id','name','start_time','end_time','sort','status'],'wanlshop/activity/activity_group_time_slot'),
  periods: module('期数管理','platformPeriods',['id','periods','periods_this','pool','pool_last','status','note'],'wanlshop/activity/activity_group_pool'),
  shops: module('店铺样本','platformShops',['id','shopname','ownerId','tenantId','status'],'本地扩展：中台 shop 关系'),
  products: module('商品与规格','products',['id','image','name','shopId','category','memberPrice','stock','paymentRatio','status'],'本地扩展：商家商品')
};
platformModules.shops.title='店铺管理';
platformModules.tenants=module('平台资料','platformTenants',['id','name','status'],'本地平台资料');
platformModules.refunds=module('售后处理','refunds',['id','orderId','memberId','amount','reason','status','createdAt'],'本地售后');
platformModules.audit=module('操作日志','audit',['id','actor','action','target','createdAt'],'本地操作审计');
platformModules.memberRequests=module('会员申请与反馈','memberRequests',['id','name','type','contact','status','reply','createdAt'],'本地消费者申请');
platformMenu[7].items.push(['memberRequests','会员申请与反馈']);
platformModules.currencyPoints=module('积分账单','platformCurrencyLogs',currencyColumns,'本地账户扩展',{currency:'points'});
platformMenu[3].items.push(['currencyPoints','积分账单']);
platformModules.currencyReportingPoints=module('算力积分账单','platformCurrencyLogs',currencyColumns,'本地算力积分账户',{currency:'currency_bdjf'});
platformModules.reportingExchanges=module('算力积分兑换记录','platformReportingExchanges',['id','date','user_id','amount','electronicAmount','ratio','planCount','reason','actor','createdAt'],'按订单分日释放：金额×0.85%~0.89%/天');
platformMenu[3].items.unshift(['currencyReportingPoints','算力积分账单']);
platformModules.members.columns.splice(platformModules.members.columns.indexOf('quota')+1,0,'reportingPoints');
Object.assign(labels,{reportingPoints:'算力积分',currency_bdjf:'算力积分'});Object.assign(states,{reporting_grant:'算力积分赠送',reporting_refund:'算力积分退款撤回',reporting_voucher_grant:'赠送抵扣券入账',reporting_voucher_refund:'赠送抵扣券退款撤回'});
Object.assign(states,{reporting_exchange:'算力积分兑换抵扣券'});
Object.assign(labels,{date:'兑换日期',electronicAmount:'到账抵扣券',ratio:'兑换比例',pointsBefore:'兑换前算力积分',pointsAfter:'兑换后算力积分',electronicBefore:'兑换前抵扣券',electronicAfter:'兑换后抵扣券',debitLogId:'积分扣减流水',creditLogId:'抵扣券到账流水',memberCode:'会员ID'});
platformMenu[3].items.push(['reportingExchanges','算力积分兑换记录']);
platformModules.reportingPlans=module('算力积分发放计划','platformReportingPlans',['id','orderId','memberId','memberName','baseAmount','targetAmount','releasedAmount','startDate','lastDate','status'],'本地：每单一条，履约次日起发，发满即停');
platformMenu[3].items.push(['reportingPlans','算力积分发放计划']);
platformModules.reportingBoosts=module('特惠套餐直推加速','reportingReferralBoosts',['id','orderId','memberName','inviterName','baseAmount','rateBps','requestedAmount','issuedAmount','fromPointsAmount','fromQuotaAmount','status','reason','createdAt'],'推荐人把下级订单金额的15%即时兑成消费券');
platformMenu[3].items.push(['reportingBoosts','特惠套餐直推加速']);
Object.assign(labels,{inviterName:'推荐人',rateBps:'加速比例(万分位)',requestedAmount:'应兑(元)',issuedAmount:'实兑(元)',fromPointsAmount:'算力积分扣减(元)',fromQuotaAmount:'消费积分扣减(元)',orderNo:'订单号'});
Object.assign(labels,{startDate:'起发日',lastDate:'最近发放日',orderId:'订单ID',planCount:'当日在发订单数',baseAmount:'订单金额(元)',targetAmount:'应发合计(元)',releasedAmount:'已发(元)'});
Object.assign(states,{active:'发放中',done:'已发满'});
platformMenu[3].items.push(['automation','自动任务']);
platformMenu[5].items.push(['draws','开奖记录']);
platformModules.draws=module('开奖记录','platformDraws',['id','group_id','activity_id','amount','currency','status','executedAt'],'本地自动开奖');
Object.assign(labels,{automaticDraw:'开奖触发条件',winnerCount:'中奖人数',rewardCurrency:'奖励账户',winnerReward:'中奖者奖励',loserReward:'未中奖者奖励',expiresAt:'团截止时间',draw_id:'开奖记录',executedAt:'执行时间',reversedAt:'冲回时间',commitment:'候选名单校验值',algorithm:'随机方法',policy:'规则快照',snapshot:'分红快照',target_id:'业务对象',attempts:'尝试次数',error:'失败原因',lastAt:'最近检查',basis:'计提口径',tier:'分红档位',baseCents:'计提金额(分)',amountCents:'分红金额(分)',policyVersion:'规则版本',mode:'计算模式',reward:'奖励金额'});
Object.assign(states,{drawn:'已开奖',draw:'开奖奖励',yes:'中奖',no:'未中奖',retry:'待重试',skipped:'不发放',off:'关闭',full:'满员即开',deadline:'截止开奖'});
for(const [key,title,columns] of [
  ['categories','类目',['id','name','scope','status']],['brands','品牌',['id','name','category','status']],['pages','店铺装修',['id','name','position','status']],['stores','线下门店',['id','name','address','status']],['services','便民服务',['id','name','group','status']],['announcements','公告',['id','name','scope','status']],['freight','运费模板',['id','name','valuation','firstFee','status']],['coupons','优惠券',['id','name','value','minimum','status']],['activities','营销活动',['id','name','type','startAt','endAt','status']],['groupProducts','拼团商品',['id','name','productId','groupPrice','teamSize','status']],['videos','种草内容',['id','name','type','status']],['reviews','评论',['id','name','productId','score','status']]
])platformModules[key]=module(title,key,columns,'本地商城管理');
Object.assign(labels,{actor:'操作人',action:'操作',target:'对象/原因',reason:'原因',scope:'范围',valuation:'计价方式',firstFee:'首费',value:'面额',minimum:'门槛',group:'区域',score:'评分',address:'地址',position:'位置'});
Object.assign(states,{approved:'已同意',settlement:'手工结算入账',reversed:'已冲回'});
export const relations = [
  {from:'platformLotteryGroups',field:'draw_id',to:'platformDraws',source:'本地开奖',evidence:'团指向唯一开奖结果，不重复开奖'},
  {from:'platformLotteryEntries',field:'draw_id',to:'platformDraws',source:'本地开奖',evidence:'参与明细关联中奖标记与奖励结果'},
  {from:'platformDraws',field:'group_id',to:'platformLotteryGroups',source:'本地开奖',evidence:'开奖、奖励和原团同事务保存'},
  {from:'platformDraws',field:'activity_id',to:'platformLotteries',source:'本地开奖',evidence:'结果保留活动与创建时规则快照'},
  {from:'members',field:'inviterId',to:'members',source:'user.inviter_id',evidence:'页面字段；本地实现邀请树'},
  {from:'members',field:'tenantId',to:'tenants',source:'user.saas_id / saas.name',evidence:'字段关联；租户权限策略待确认'},
  {from:'shops',field:'ownerId',to:'members',source:'本地扩展',evidence:'本地建模；原站店主字段未读取'},
  {from:'shops',field:'tenantId',to:'tenants',source:'本地扩展',evidence:'本地店铺归属'},
  {from:'products',field:'shopId',to:'shops',source:'商品店铺归属',evidence:'本地扩展'},
  {from:'orders',field:'memberId',to:'members',source:'wanlshop_order.user_id / user.username',evidence:'原站嵌套关系'},
  {from:'orders',field:'shopId',to:'shops',source:'wanlshop_order.shop.shopname',evidence:'原站嵌套关系'},
  {from:'orders',field:'items[].productId',to:'products',source:'订单商品列表',evidence:'原站页面；本地快照'},
  {from:'platformCurrencyLogs',field:'user_id',to:'members',source:'user_id / user.username',evidence:'原站嵌套关系'},
  {from:'platformCurrencyLogs',field:'service_ids',to:'业务来源',source:'type + service_ids',evidence:'多态业务引用；具体规则待确认'},
  {from:'platformSettlements',field:'order_id',to:'orders',source:'wanlshop_order_sync.order_id',evidence:'字段关联推断'},
  {from:'platformSettlements',field:'goods_id',to:'products',source:'wanlshop_order_sync.goods_id',evidence:'字段关联推断'},
  {from:'platformSettlements',field:'user_id',to:'members',source:'wanlshop_order_sync.user_id',evidence:'原站嵌套关系'},
  {from:'platformSettlements',field:'shop_id',to:'shops',source:'wanlshop_order_sync.shop_id',evidence:'字段关联推断'},
  {from:'platformLotteries',field:'shop_id',to:'shops',source:'wanlshop_activity.shop_id',evidence:'字段关联推断'},
  {from:'platformLotteryGroups',field:'activity_id',to:'platformLotteries',source:'activity_id',evidence:'字段关联推断'},
  {from:'platformLotteryGroups',field:'goods_id',to:'products',source:'goods_id',evidence:'字段关联推断'},
  {from:'platformLotteryGroups',field:'shop_id',to:'shops',source:'shop_id',evidence:'字段关联推断'},
  {from:'platformLotteryGroups',field:'leader_id',to:'members',source:'leader_id',evidence:'字段关联推断'},
  {from:'platformLotteryEntries',field:'group_id',to:'platformLotteryGroups',source:'group_id',evidence:'字段关联推断'},
  {from:'platformLotteryEntries',field:'activity_id',to:'platformLotteries',source:'activity_id',evidence:'字段关联推断'},
  {from:'platformLotteryEntries',field:'goods_id',to:'products',source:'goods_id',evidence:'字段关联推断'},
  {from:'platformLotteryEntries',field:'user_id',to:'members',source:'user_id',evidence:'字段关联推断'},
  {from:'platformLotteryEntries',field:'order_no',to:'orders',source:'order_no',evidence:'字段关联推断'}
];

platformModules.lotteries.columns.push('automaticDraw','winnerCount','winnerReward','loserReward');
platformModules.lotteryGroups.columns.push('slot_id','session_date','period_id','expiresAt','draw_id');
platformModules.lotteryEntries.columns.push('reward','draw_id');
Object.assign(labels,{slot_id:'每日拼团时间',session_date:'场次日期',period_id:'关联期数',session:'冻结场次'});
relations.push({from:'platformLotteryGroups',field:'slot_id',to:'platformTimeSlots',source:'本地场次',evidence:'创建团时冻结北京时间窗口'},{from:'platformLotteryGroups',field:'period_id',to:'platformPeriods',source:'本地期数',evidence:'仅关联期数，不执行奖池公式'});
platformMenu[0].items.push(['groupWorkbench','抽奖工作台']);
platformMenu[0].items.push(['groupData','抽奖数据中心']);
platformModules.promotionRedemptions=module('历史积分兑换记录','promotionRedemptions',['id','memberId','orderId','status','quotaTotal','quotaRedeemed','targetCurrency'],'旧计划原始记录，新规则使用抽奖数据中心');
platformMenu[5].items.push(['promotionRedemptions','历史积分兑换记录']);
Object.assign(labels,{totalUnits:'计划总量（万分单位）',redeemedUnits:'已兑换（万分单位）',targetCurrency:'兑换账户',ruleModel:'促销规则模型',pointsBasis:'3倍算力基数',referralMode:'推荐奖励方式',promotionResult:'促销结果'});
Object.assign(states,{group_pending:'拼团待开奖',group_lost:'未中奖已退回','pending-configuration':'分期表待配置','consumer-promotion-v2':'10单双账户促销'});

Object.assign(labels,{quotaTotal:"消费积分总额",quotaRedeemed:"已兑换积分"});
Object.assign(states,{"pending-configuration":"兑换待配置",group_pending:"拼团待开奖",group_lost:"未中奖已退回","group-payment":"拼团支付","group-principal":"拼团本金退回"});

if(!platformModules.refunds.columns.includes("type"))platformModules.refunds.columns.push("type");
states.exchange="换货";

platformModules.lotteries.columns.push("ruleModel","pointsBasis","startAt","endAt");
Object.assign(labels,{nums:"成团名额",need_num:"成团名额",join_num:"已参团名额",startAt:"开始时间",endAt:"结束时间"});
relations.push(
  {from:'platformReportingExchanges',field:'user_id',to:'members',source:'手工兑换',evidence:'同会员算力积分兑换抵扣券'},
  {from:'platformReportingExchanges',field:'debitLogId',to:'platformCurrencyLogs',source:'手工兑换',evidence:'关联积分扣减流水'},
  {from:'platformReportingExchanges',field:'creditLogId',to:'platformCurrencyLogs',source:'手工兑换',evidence:'关联抵扣券到账流水'}
);

// 商家管理（多店经营）：EDI 资质办妥前只开放后台代录入，小程序端没有入驻入口。
// 放在「商城配置」之前 —— 必须等前面所有 platformMenu[索引] 操作执行完再插入，
// 否则后面的索引会整体偏移一组。
{
  const configIndex = platformMenu.findIndex(group => group.title === '商城配置');
  const merchantGroup = {
    title: '商家管理',
    local: true,
    items: [['merchants', '商家入驻']]
  };
  if (configIndex >= 0) platformMenu.splice(configIndex, 0, merchantGroup);
  else platformMenu.push(merchantGroup);
  platformModules.merchants = module('商家入驻', 'merchantApplications', ['id', 'merchantName', 'licenseNo', 'status', 'ownerMemberName', 'shopId'], '本地多店入驻');
  Object.assign(labels, {
    merchantName: '商家名称', licenseNo: '营业执照号', legalPerson: '法定代表人',
    ownerMemberName: '负责人', agreementVersion: '协议版本', signedBy: '签署人',
    expiresAt: '有效期至', daysLeft: '剩余天数', merchantCents: '商家应结', platformCents: '平台留存'
  });
  Object.assign(states, {
    draft: '录入中', submitted: '待审核', approved: '待签协议', agreement_signed: '待缴保证金',
    deposit_paid: '待开通', active: '经营中', suspended: '已暂停', exited: '已退出',
    expiring: '即将到期', expired: '已过期'
  });
}
