import { sxfSettingsView, bindSxfSettings } from '../admin/suixingpay.mjs';
import { createGroupDataPage } from './group-data.mjs';
import { createGroupOpeningSettings } from './group-opening-settings.mjs';
import { createReportsPage } from './reports.mjs';
import { paymentRatioHTML, installProductSaleEditor } from '../admin/product-sale.mjs';
import { createManager } from './manage.mjs?v=20261206b';
import { createOfflineWorkspace } from './offline-stores.mjs';
import { createBarterPage } from './barter.mjs?v=20261129d';
import { createMerchantsPage } from './merchants.mjs';
import { createIssuancePanel } from './issuance.mjs?v=20261205a';
import { createPrintDevicesPage } from './print-devices.mjs?v=20261209a';
import { createReferralSettingsPage } from './referral-settings.mjs';
import { installPasswordChange } from '../admin/account-password.mjs';
import { accountText } from '../admin/account-format.mjs';
const $=s=>document.querySelector(s),esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
let schema,stats,route='dashboard',page=1,q='',state='',shop='',member='',memberKind='',source='',from='',to='',sequence=0,toastTimer;
// 最近记账流水：默认折叠、默认只看近三天。ledgerFrom/ledgerTo 有值时按日期查，否则按 ledgerDays 取最近 N 天（0 = 全部）。
// 折叠状态放在模块里，因为每次 render 都是整块 innerHTML 覆盖，DOM 自身的状态留不住。
// 默认展开：进页面就要能直接看到近三天流水，收起只是用户主动的动作。
let ledgerOpen=true,ledgerFrom='',ledgerTo='',ledgerDays=3;
// 现金台账的折叠/区间状态与流水分开存，两个面板各查各的。
let cashOpen=true,cashFrom='',cashTo='',cashDays=3;
// 嵌入模式：商家后台的「抽奖工作台」用 iframe 复用本页渲染，只显示正文，不输出总后台顶栏/侧边菜单。
// 白名单之外的板块一律拉回工作台，避免在店铺后台里顺带操作平台级数据。
const embed = new URLSearchParams(location.search).get('embed') === '1';
const embedRoutes = new Set(['groupWorkbench','groupData','lotteries','timeSlots','periods','lotteryGroups','lotteryEntries','automation','draws','orders']);
if (embed) document.body.classList.add('embed');
let opened=['dashboard'],manager,trash=false,readOnly=false,accountDialog;
const titles={dashboard:'总控制台',overview:'中台管理',network:'网络图',relations:'数据关系',automation:'自动任务',shopSettings:'商城资料',configSettings:'物流与展示配置',activitySettings:'活动公示',groupWorkbench:'抽奖工作台',businessReports:'营业报表',accounts:'后台账号',companyAccount:'渔洲易选总账号'};
const lookup=new Map();
async function api(path,method='GET',data,prefix='platform') {
  const res=await fetch('/api/'+prefix+'/'+path,{method,headers:{'Content-Type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
  const value=await res.json();if(!res.ok){if(res.status===401)showLogin();throw new Error(value.message||'请求失败');}return value.data;
}
function showLogin(){$('#app').hidden=true;$('#login').hidden=false;}
installPasswordChange({ onSignedOut: showLogin });
const productSale = installProductSaleEditor({ api, esc, onSaved: async message => { toast(message); await refreshManagement(); }, onError: e => toast(e.message) });
document.addEventListener('click', e => { const b = e.target.closest('button'); if (!b || b.disabled) return; if (b.dataset.productPayment) productSale.open(b.dataset.productPayment).catch(e => toast(e.message)); else if (b.dataset.productToggle) productSale.toggle(b.dataset.productToggle, b); });
const offlineWorkspace = createOfflineWorkspace({ api, esc, toast, refresh: render });
const groupDataPage = createGroupDataPage({ api, esc, toast, refresh: render });
const groupOpeningSettings = createGroupOpeningSettings({api,esc,toast,refresh:render});
const reportsPage = createReportsPage({ api, esc, toast, refresh: render });
// 易货接口挂在 /api/admin/barter（backend/server.mjs:184），平台端默认的 /api/platform/barter 会 404；
// 两端共用同一套 admin 会话（都是 role=admin），所以显式换前缀即可，无需另开权限。
const barterPage = createBarterPage({ api: (path, method, data) => api(path, method, data, 'admin'), esc, toast, refresh: render });
const printDevicesPage = createPrintDevicesPage({ api, esc, toast, refresh: render });
const referralSettingsPage = createReferralSettingsPage({ api, esc, toast, refresh: render });
// 商家入驻：EDI 资质办妥前只开放后台代录入，接口全在 /api/platform/merchants 下
const merchantsPage = createMerchantsPage({ api, esc, toast, refresh: render });
// 权益发行（邀请赠券规则 + 总账号批量发放抵扣券）挂在「渔洲易选总账号」页里
const issuancePanel = createIssuancePanel({ api, esc, toast, refresh: render });
titles.groupData = '抽奖数据中心';
titles.barter = '易货专区';
titles.merchants = '商家入驻';
titles.suixingpay = '支付配置';
titles.offlineStores = '线下门店经营';
titles.printDevices = '打印设备';
titles.referralRule = '好物优选分账';
function toast(text){$('#toast').textContent=text;$('#toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').hidden=true,3500);}
const titleFor=id=>titles[id]||schema.modules[id]?.title||id;
const heading=(title,text,action='')=>`<div class="heading"><div><h1>${esc(title)}</h1><p>${esc(text)}</p></div>${action?`<div class="heading-actions">${action}</div>`:''}</div>`;
const empty=text=>`<div class="empty"><span>▤</span>${esc(text)}<p>可调整筛选条件或查看关联样本。</p></div>`;
const badge=value=>`<span class="badge ${esc(value)}">${esc(schema.states[value]||value||'—')}</span>`;
const money=v=>v===''||v===undefined?'待确认':Number.isFinite(Number(v))?'¥ '+accountText(v):esc(v);
function nav(){
  if(embed) return;
  const icons=['▦','◈','♙','▣','▤','☆','◇','⚙'];
  $('#menu').innerHTML=schema.menu.map((g,i)=>`${g.local?'<div class="nav-heading">平台管理工具</div>':''}<details ${g.items.some(([id])=>id===route)||i===1?'open':''}><summary><span class="nav-icon">${icons[i]||'⌂'}</span>${esc(g.title)}</summary>${g.items.map(([id,title])=>`<a href="#${id}" class="${route===id?'active':''}">${esc(title)}</a>`).join('')}</details>`).join('');
  const text=$('#menu-search').value.trim();if(text)filterMenu(text);
  $('#tabbar').innerHTML=opened.map(id=>`<a href="#${id}" class="${id===route?'active':''}">${esc(titleFor(id))}</a>`).join('');$('#crumb').textContent=titleFor(route);
}
function filterMenu(text){for(const d of $('#menu').querySelectorAll('details')){let found=false;for(const a of d.querySelectorAll('a')){a.hidden=!a.textContent.includes(text);found||=!a.hidden;}d.hidden=!found; if(text && found)d.open=true;}}
function link(kind,id,title){return id?`<button class="row-link" data-record-kind="${esc(kind)}" data-record-id="${esc(id)}">${esc(title||lookup.get(kind+'/'+id)||id)}</button>`:'<span class="muted">—</span>';}
function cell(row,key,kind){const value=row[key];if(key==='memberType')return `<span class="member-type ${value==='merchant'?'merchant':'normal'}">${value==='merchant'?'商家会员':'普通会员'}</span>`;if(key==='memberId'&&kind==='members')return `${esc(value)}${row.memberType==='merchant'?'<span class="merchant-badge">商家</span>':''}`;if(key==='consumption'||row.currency==='currency_xfq'&&['money','before','after'].includes(key))return esc(accountText(value||0));if(kind==='platformReportingExchanges'&&['amount','electronicAmount','pointsBefore','pointsAfter','electronicBefore','electronicAfter'].includes(key))return esc(value);if(key==='reportingPoints'||row.currency==='currency_bdjf'&&['money','before','after'].includes(key))return esc(accountText(value||0).replace(/\.0+$/,''));if(key==='paymentRatio')return paymentRatioHTML(row, esc);if(key==='name'&&kind==='products')return `<span class="product-table-name">${esc(value)}</span>`;if(key==='status'&&kind==='products')return `<span class="badge ${esc(value)}">${esc({normal:'已上架',hidden:'已下架',pending:'审核中'}[value]||value)}</span>`;if(key==='ruleModel')return esc({'uniform-paid-entry':'历史固定奖励','consumer-promotion-v2':'历史抵扣券/余额促销','consumer-promotion-v3':'抵扣券/消费券新规则','consumer-promotion-cash-v4':'抵扣券/现金新规则'}[value]||'历史固定奖励');if(value&&['policy','drawPolicy'].includes(key)&&value.model==='consumer-promotion-v3')return '10单成团 · 1单中奖<br>40%抵扣券＋60%消费券<br>未中奖两券本金＋各1%原账户返还<br>中奖整单3倍消费积分 · 团长双6%<br>23:59统计 · 次日00:59按积分占比发消费券';if(key==='pointsBasis')return esc({total:'整单金额',wallet:'余额支付额',pending:'待确认'}[value]||'—');if(value&&['policy','drawPolicy'].includes(key)&&value.model==='consumer-promotion-cash-v4')return '10单成团 · 1单中奖<br>40%抵扣券＋60%现金（随行付实收）<br>未中奖：抵扣券回账户＋现金活动结束即退回随行付原账户＋本单金额1%消费券<br>中奖：现金部分3倍消费积分<br>团长：单笔售价5%（消费券60%＋抵扣券40%）<br>直推：未中奖订单2%（消费券60%＋抵扣券40%）';if(value&&['policy','drawPolicy'].includes(key)&&value.model==='consumer-promotion-v2')return `10单成团 · 1单中奖<br>40%抵扣券＋60%余额<br>未中奖：本金原账户退回＋各1%奖励<br>中奖：${value.pointsBasis==='wallet'?'余额支付额':'整单金额'}3倍消费积分<br>团长：全团金额6%抵扣券＋6%消费积分<br>兑换：待分期表`;if(value&&['policy','drawPolicy'].includes(key))return `触发：${esc(schema.states[value.trigger]||value.trigger)}<br>成团 ${value.need} 人 · 中奖 ${value.winnerCount} 人<br>中奖奖励 ${money(value.winnerCents/100)} · 未中奖奖励 ${money(value.loserCents/100)}<br>账户：${esc(schema.management.accounts[value.currency])}`;if(value&&typeof value==='object')return `<pre class="snapshot-json">${esc(JSON.stringify(value,null,2))}</pre>`;
  if(kind==='memberRequests' && ['type','status'].includes(key))return esc(schema.management.schemas.memberRequests.fields.find(f=>f.key===key)?.options?.[value] || value || '—');
  if(key==='image')return value?`<img class="table-image" src="${esc(value)}" alt="商品图">`:'—';
  if(key==='id')return kind==='audit'?esc(row.id):link(kind,row.id,row.id);
  if(key==='user_id'||key==='leader_id'||key==='ownerId'||key==='inviterId'||(key==='memberId'&&kind==='orders'))return link('members',value);
  if(['shopId','shop_id'].includes(key))return link('shops',value);
  if(key==='goods_id')return link('products',value);
  if(key==='activity_id')return link('platformLotteries',value);
  if(key==='slot_id')return link('platformTimeSlots',value);if(key==='period_id')return link('platformPeriods',value);
  if(key==='group_id')return link('platformLotteryGroups',value);if(key==='draw_id')return link('platformDraws',value);
  if(['order_id','order_no','orderId'].includes(key))return link('orders',value);
  if(key==='tenantId')return link('tenants',value);
  if(key==='service_ids'){const target={pay:'orders',refund:'orders',settlement:'platformSettlements',draw:'platformDraws'}[row.type];return target?link(target,value):esc(value||'—');}
  if(['currency','mType'].includes(key))return esc(schema.management.accounts[value]||schema.labels[value]||value||'—');
  if(key==='state'&&value==='shipping'&&row.fulfillment==='pickup')return '<span class="badge shipping">待自提</span>';
  if(['state','status','statusb','type','role','win','automaticDraw'].includes(key))return badge(value);
  if(['merchantWallet','electronic','consumption','total','amount','payamount','memberPrice','money','before','after','handingfee','taxes','pool','pool_last','winnerReward','loserReward','reward','purchase_bd','groupLottery','revenue','expense','salaray'].includes(key))return `<span class="money ${key==='money'?(Number(value)>0?'positive':Number(value)<0?'negative':''):''}">${money(value)}</span>`;
  if(key.endsWith('At'))return value?esc(new Date(value).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}).slice(0,16)):'—';
  return esc(schema.states[value] ?? (value===undefined||value===null||value===''?'—':value));
}
function table(rows,key,columns){const kind=schema.modules[key]?.kind||key;if(!rows.length)return empty('暂无匹配记录');return `<div class="table-wrap"><table><thead><tr>${columns.map(c=>`<th>${esc(c==='memberId'&&kind==='orders'?'会员':kind==='platformReportingExchanges'&&c==='amount'?'扣减算力积分':schema.labels[c]||c)}</th>`).join('')}<th>数据来源</th><th class="actions-head">操作</th></tr></thead><tbody>${rows.map(row=>`<tr>${columns.map(c=>`<td>${cell(row,c,kind)}</td>`).join('')}<td>${badge(row.source==='aggregate'?'aggregate':row.source==='synthetic'?'synthetic':'local')}</td><td class="actions-cell">${['platformDailyStats','audit'].includes(kind)?'—':link(kind,row.id,'查看关联')}${manager?.buttons(key,row)||''}</td></tr>`).join('')}</tbody></table></div>`;}
function statsCards(s,overview=false){const cards=overview?[['店铺',s.shops,'商城店铺数量','⌂'],['商品 | SKU',s.goods+' | '+s.skus,'商品与规格数量','▧'],['会员',s.members,'当前本地会员','♙'],['今日订单',s.todayOrders,'本地订单数量','▤']]:[['会员总数',s.members,'含 '+s.syntheticMembers+' 名虚构会员','♙'],['商品总数',s.goods,'既有小程序商品','▧'],['订单总数',s.orders,'含 '+s.syntheticOrders+' 笔虚构订单','▤'],['店铺总数',s.shops,'本地关联样本','⌂']];return `<div class="stats">${cards.map(([label,num,sub,sym])=>`<div class="stat"><strong>${num}</strong><span>${label}</span><small>${esc(sub)}</small><em>${sym}</em></div>`).join('')}</div>`;}
function dashboard(s){const max=Math.max(1,...s.trend.map(t=>t.amount)),points=s.trend.map((d,i)=>`${i*100},${130-d.amount/max*115}`).join(' ');return heading('总控制台','用于展示本地系统统计、经营记录和数据关联。','<a class="button blue" href="#relations">◇ 查看数据关系</a>')+statsCards(s)+`<div class="notice">总后台可维护资料、处理订单、审核财务及配置活动；统计来自本机数据库。虚构样本带有标记，可与本地联调订单分别筛选。</div><div class="small-stats">${['unpaid','shipping','receiving','commenting','completed','cancelled'].map(key=>`<a class="small-stat" href="#orders" data-order-state="${key}"><strong>${s.counts[key]}</strong><span>${esc(schema.states[key])}</span></a>`).join('')}</div>${s.counts.pickup?`<div class="notice amber">另有 <strong>${s.counts.pickup}</strong> 笔自提订单待核销，请到 <a href="#offlineStores">线下门店</a> 处理。</div>`:''}<div class="split"><section class="panel blue-line"><div class="panel-header">近七日订单金额<small>含虚构样本 · 元</small></div><div class="chart"><svg viewBox="-5 -5 610 145" preserveAspectRatio="none">${[15,55,95,130].map(y=>`<path d="M0 ${y}H600" stroke="#e9eff5" stroke-dasharray="5 4"/>`).join('')}<polygon points="0,135 ${points} 600,135" fill="#e5f3fc"/><polyline points="${points}" fill="none" stroke="#3c8dbc" stroke-width="2" vector-effect="non-scaling-stroke"/></svg><div class="chart-labels">${s.trend.map(t=>`<span>${t.date.slice(5)}</span>`).join('')}</div></div></section><section class="panel"><div class="panel-header">关联概览<small>当前数据库</small></div><div class="quick-grid">${[['members',s.members,'会员网络'],['currencyCny',s.currencyLogs,'账户流水'],['settlements',s.settlements,'结算记录'],['lotteries',s.activities,'活动资料']].map(([id,num,label])=>`<a href="#${id}"><strong>${num}</strong>${label}</a>`).join('')}</div></section></div><section class="panel"><div class="panel-header">最近订单<small><a href="#orders">查看全部 ›</a></small></div>${table(s.recent,'orders',schema.modules.orders.columns)}</section>`;}
function overview(s){return heading('中台管理','查看平台经营数据，跨会员与店铺查询业务记录。')+statsCards(s,true)+`<div class="notice amber">总后台与商家后台共用业务数据，订单、商品和财务可在本页管理。也可进入 <a href="/admin/" target="_blank" rel="noopener">商家后台 ↗</a>。</div><div class="split"><section class="panel blue-line"><div class="panel-header">平台流水结构<small>本地样本口径</small></div><div class="formula">商品订单已收款记录：<strong>${money(s.total)}</strong><br>原站统计分为：线上 / 线下 / 易货流水<br>支付构成：三方支付、余额、消费抵用券、礼品兑换券<br><span class="muted">本地尚未接入渠道支付分账，不能按原站公式拆分金额。</span></div></section><section class="panel"><div class="panel-header">数据关系入口</div><div class="quick-grid"><a href="#shops"><strong>⌂</strong>店铺 → 商品</a><a href="#network"><strong>♙</strong>会员 → 邀请网络</a><a href="#currencyCny"><strong>¥</strong>分币种流水 → 账户明细</a><a href="#lotteryGroups"><strong>☆</strong>活动 → 参团明细</a></div></section></div><section class="panel"><div class="panel-header">订单待办</div><div class="small-stats" style="margin:0;border:0">${Object.entries(s.counts).map(([k,n])=>`<a class="small-stat" href="#orders" data-order-state="${k}"><strong>${n}</strong><span>${k==='pickup'?'待自提':esc(schema.states[k])}</span></a>`).join('')}</div></section>`;}
function companyAccountPage(v,inv,issuance=''){
  const stamp=v.reconcile.checkedAt?new Date(v.reconcile.checkedAt).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}):'';
  // 时间一律按北京时间显示。流水里 postedAt / paidAt 存的都是 UTC（形如 2026-12-03T16:00:12Z），
  // 以前这里直接 slice(0,19) 截字符串，等于把 UTC 当北京时间显示：12-04 00:00 的分录会写成
  // 「2026-12-03 16:00:12」，看起来像是筛选把前一天的数据混进来了，其实筛选和显示不同口径。
  const bj=iso=>{const t=Date.parse(iso||'');return Number.isFinite(t)?new Date(t).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}):String(iso||'');};
  const banner=!v.reconcile.opened
    ?`<div class="notice amber"><strong>尚未期初建账</strong> · 会员手里已有的存量余额还没有记成公司已发行，下表的差额属正常现象。执行一次期初建账脚本后差额应清零。<span class="muted" style="display:block;margin-top:5px">核对时间 ${esc(stamp)} · 覆盖 ${v.members} 位会员</span></div>`
    :v.reconcile.ok
    ?`<div class="notice ok"><strong>对账通过</strong> · ${v.balanceRows.length} 个科目的「总账号余额 ＋ 会员余额合计」全部相抵为零${v.reconcile.openedAt?` · 期初建账于 ${esc(bj(v.reconcile.openedAt))}`:''}<span class="muted" style="display:block;margin-top:5px">核对时间 ${esc(stamp)} · 覆盖 ${v.members} 位会员</span></div>`
    :`<div class="notice danger"><strong>对账不平</strong> · 下表差额不为零的科目，说明有绕过记账入口的改动（直接改库、脚本写入或程序缺陷），需按流水逐笔追查。<span class="muted" style="display:block;margin-top:5px">核对时间 ${esc(stamp)} · 覆盖 ${v.members} 位会员</span></div>`;
  const balanceRows=v.balanceRows.map(row=>`<tr${row.ok?'':' style="background:#fdf3f2"'}>
<td><span class="row-name">${esc(row.label)}</span><small>${esc(row.key)}</small></td>
<td class="money">${esc(row.companyText)}</td>
<td class="money">${esc(row.memberText)}</td>
<td class="money ${row.ok?'':'negative'}">${esc(row.diffText)}</td>
<td>${row.ok?'<span class="badge normal">平</span>':'<span class="badge hidden">不平</span>'}${row.trashText?`<small>回收站内会员另挂 ${esc(row.trashText)}</small>`:''}</td></tr>`).join('');
  const cash=v.cash;
  // 折叠标题条上要报「区间 + 条数」，和流水一致。三个合计卡片是全量累计，不随区间变。
  const cashRange=cash.rangeLabel||'近三天';
  const cashTotal=Number.isFinite(cash.total)?cash.total:cash.entries.length;
  const cashAllTotal=Number.isFinite(cash.allTotal)?cash.allTotal:cashTotal;
  const cashMore=(cashAllTotal>cashTotal?`，全部 ${cashAllTotal} 笔`:'')+(cashTotal>cash.entries.length?`，只显示最近 ${cash.entries.length} 笔`:'');
  const cashFiltered=Boolean(cashFrom||cashTo);
  const cashRows=cash.entries.length?cash.entries.map(item=>`<tr>
<td>${esc(bj(item.at))}</td>
<td>${esc(item.boardLabel)}</td>
<td>${item.kind==='income'?'<span class="badge paid">实收</span>':'<span class="badge hidden">退回</span>'}</td>
<td class="money ${item.kind==='income'?'positive':'negative'}">${item.kind==='income'?'+':'-'}${esc(item.amountText)}</td>
<td>${esc(item.transactionId||'—')}</td>
<td>${link('orders',item.orderId)}</td>
<td>${esc(item.note||'')}</td></tr>`).join(''):'<tr><td colspan="7">暂无现金收付记录。</td></tr>';
  const logRows=v.logs.length?v.logs.map(item=>`<tr>
<td>${esc(bj(item.postedAt))}</td>
<td>${esc(item.currencyLabel)}</td>
<td>${item.direction==='issue'?'<span class="badge running">发行</span>':'<span class="badge normal">回收</span>'}</td>
<td class="money ${Number(item.unitsText)<0?'negative':'positive'}">${esc(item.unitsText)}</td>
<td>${item.memberId?link('members',item.memberId,item.memberName||item.memberNo):'<span class="muted">—</span>'}</td>
<td>${item.memberNo?`<span class="member-no">${esc(item.memberNo)}</span>`:'<span class="muted">—</span>'}</td>
<td>${esc(item.type||'')}</td>
<td>${esc(item.note||'')}</td></tr>`).join(''):'<tr><td colspan="8">暂无记账流水。</td></tr>';
  // 折叠面板：默认收起，收起时只报「区间 + 条数」，展开后才有筛选器和表格。
  const logRange=v.logRange||{},logTotal=Number.isFinite(v.logsTotal)?v.logsTotal:v.logs.length;
  const logMore=logTotal>v.logs.length?`，只显示最近 ${v.logs.length} 条`:'';
  const logQuick=[[3,'近三天'],[7,'近七天'],[30,'近三十天'],[0,'全部']];
  const logFiltered=Boolean(ledgerFrom||ledgerTo);
  const qrEnv=String(inv&&inv.environment||'');
  const inviteCard=inv?`<section class="panel blue-line">
<div class="panel-header"><span style="display:flex;align-items:center;gap:8px">官方邀请码<span class="badge ${qrEnv==='release'?'normal':'running'}">${qrEnv==='release'?'正式版码':'体验版码'}</span></span><small>新会员只能从这里扫进来</small></div>
${qrEnv==='release'?'':`<div class="notice amber" style="margin:14px 18px 0">这张是<strong>体验版码</strong>：只有微信后台加进「体验成员」的账号能扫开，普通用户扫码会提示小程序未上线。<br>要对外发放，请把服务端 <code>FHBOSS_QRCODE_ENV</code> 改为 <code>release</code> 并重启服务，刷新本页后会自动生成正式版码。</div>`}
<div style="padding:20px 18px;display:flex;gap:24px;align-items:center;flex-wrap:wrap">
${inv.image&&inv.image.base64?`<img src="data:${esc(inv.image.mime||'image/png')};base64,${esc(inv.image.base64)}" alt="官方邀请码" style="width:180px;height:180px;border-radius:12px;background:#fff">`:''}
<div><div class="muted">邀请码</div>
<div class="row-name" style="font-size:20px;letter-spacing:1px">${esc(inv.code)}</div>
<div class="muted" style="margin-top:8px">小程序路径：/pages/login/index?invite=${esc(inv.code)}</div>
<div class="muted">扫这个码进来的是第一级会员，每人可得 ${esc(inv.giftAmountYuan)} 抵扣券，由本账号出资</div>
</div></div>
<div class="notice" style="margin:0 18px 16px">没有经过邀请码进来的人只能浏览、不能下单，也不能再邀请别人；存量里从未绑定过推荐人的会员同样处于未激活状态，需要重新扫码绑定。</div>
</section>`:'';
  // heading() 会把说明文字转义，这里只能给纯文本：写 HTML 标签会原样显示成 &lt;strong&gt;
  return heading('渔洲易选总账号','平台第一个会员，也是所有消费券、消费积分、抵扣券、抵扣积分、认购凭证的唯一发行方。恒等式：总账号余额 ＋ 全体会员余额合计 ＝ 0。总账号余额恒为负数或 0，绝对值就是已发出、尚未被核销的权益；一笔都没发过时，它就是 0。','<button class="button" data-refresh>刷新</button>')
    +inviteCard
    +banner
    +issuance
    +`<div class="ledger-summary">
<div class="ledger-card"><span>渠道实收（累计）</span><strong>¥${esc(cash.incomeText)}</strong><em>仅认在线支付成功且已到账的记录，本地调试记账不计</em></div>
<div class="ledger-card warn"><span>原路退回（累计）</span><strong>¥${esc(cash.refundText)}</strong><em>原路退款，按退款通过时间归属</em></div>
<div class="ledger-card ${cash.netCents>=0?'ok':'warn'}"><span>现金结余</span><strong>¥${esc(cash.netText)}</strong><em>实收 － 退回，可与渠道账单逐笔核对</em></div>
</div>`
    +`<section class="panel blue-line"><div class="panel-header">权益科目余额<small>总账号余额为负；会员合计为正；两者相加必须为零</small></div><div class="table-wrap"><table><thead><tr><th>科目</th><th>总账号余额（已发行）</th><th>会员余额合计</th><th>差额</th><th>状态</th></tr></thead><tbody>${balanceRows}</tbody></table></div></section>`
    +`<details class="panel ledger-panel" id="cash-panel"${cashOpen?' open':''}>
<summary class="panel-header"><span>现金台账</span><small>${esc(cashRange)} · 共 ${cashTotal} 笔${cashMore} · 点击${cashOpen?'收起':'展开'}</small></summary>
<div class="ledger-body">
<form class="ledger-filter" id="cash-form">
<label>开始 <input type="date" name="from" value="${esc(cashFrom)}"></label>
<label>结束 <input type="date" name="to" value="${esc(cashTo)}"></label>
<button class="button blue" type="submit">查询</button>
<span class="ledger-quick">${logQuick.map(([d,title])=>`<button class="button" type="button" data-cash-days="${d}"${!cashFiltered&&cashDays===d?' data-on="1"':''}>${title}</button>`).join('')}</span>
<span class="muted">日期留空＝不限时间；上方三个卡片始终是全量累计</span>
</form>
<div class="table-wrap"><table><thead><tr><th>时间（北京时间）</th><th>板块</th><th>类型</th><th>金额（元）</th><th>渠道交易号</th><th>订单</th><th>说明</th></tr></thead><tbody>${cashRows}</tbody></table></div>
</div></details>`
    +`<details class="panel ledger-panel" id="ledger-panel"${ledgerOpen?' open':''}>
<summary class="panel-header"><span>最近记账流水</span><small>${esc(logRange.label||'近三天')} · 共 ${logTotal} 条${logMore} · 点击${ledgerOpen?'收起':'展开'}</small></summary>
<div class="ledger-body">
<form class="ledger-filter" id="ledger-form">
<label>开始 <input type="date" name="from" value="${esc(ledgerFrom)}"></label>
<label>结束 <input type="date" name="to" value="${esc(ledgerTo)}"></label>
<button class="button blue" type="submit">查询</button>
<span class="ledger-quick">${logQuick.map(([d,title])=>`<button class="button" type="button" data-ledger-days="${d}"${!logFiltered&&ledgerDays===d?' data-on="1"':''}>${title}</button>`).join('')}</span>
<span class="muted">日期留空＝不限时间；按北京时间划分自然日</span>
</form>
<div class="table-wrap"><table><thead><tr><th>时间（北京时间）</th><th>币种</th><th>方向</th><th>总账号变动</th><th>会员</th><th>会员ID</th><th>业务类型</th><th>说明</th></tr></thead><tbody>${logRows}</tbody></table></div>
</div></details>`;
}
function relationView(){const nodes=[['members','members','会员','邀请人 / 平台'],['shops','shops','店铺','店主 / 商品归属'],['products','products','商品与 SKU','店铺 / 价格 / 库存'],['orders','orders','商品订单','会员 / 店铺 / 商品快照'],['currencyCny','platformCurrencyLogs','分币种流水','会员 + 业务类型 + 业务ID'],['settlements','platformSettlements','结算记录','会员 / 商品 / 订单'],['lotteryGroups','platformLotteryGroups','拼团与参与','活动 / 商品 / 团长 / 会员']];return heading('数据关系','从原站字段提取结构，区分已观察到的关系和本地扩展。')+`<section class="panel blue-line"><div class="panel-header">业务关联图<small>点击实体进入相应列表</small></div><div class="relation-map">${nodes.map(([id,kind,name,desc])=>`<a href="#${id}" class="relation-node"><strong>${name} ↗</strong><small>${desc}</small></a>`).join('')}</div><div class="relation-caption">会员 → 店铺 → 商品 → 订单 → 结算记录<br>会员 → 分币种流水 → 商品订单<br>活动 → 团记录 → 参与明细 → 会员 / 商品订单</div></section><div class="notice amber">未取得原站数据库 DDL 和后端代码。字段关联与嵌套对象是可见证据；结算算法、邀请规则、期数与拼团的关联仍待确认。</div><section class="panel"><div class="panel-header">关联字段与证据<small>${schema.relations.length} 条映射</small></div><div class="table-wrap"><table><thead><tr><th>源实体</th><th>字段</th><th>目标实体</th><th>原站字段</th><th>依据</th></tr></thead><tbody>${schema.relations.map(r=>`<tr><td>${esc(r.from)}</td><td><code>${esc(r.field)}</code></td><td>${esc(r.to)}</td><td class="mapping">${esc(r.source)}</td><td>${esc(r.evidence)}</td></tr>`).join('')}</tbody></table></div></section>`;}
function networkView(data){const members=data.members;const byId=new Map(members.map(m=>[m.id,m]));const children=id=>members.filter(m=>m.inviterId===id);let displayed=0;
  function node(m,path=new Set()){if(path.has(m.id)||displayed++>500)return '';const next=new Set([...path,m.id]);const kids=children(m.id);return `<li><div class="tree-card"><div class="avatar">${esc(m.name?.slice(-1)||'员')}</div><div>${link('members',m.id,m.name)}<small>${esc(m.memberId)}${m.memberType==='merchant'?'<span class="merchant-badge">商家</span>':''} · ${esc(m.level||'普通会员')}</small></div>${m.sourceLabel.includes('虚构')?badge('synthetic'):''}</div>${kids.length?`<span class="tree-label">${kids.length} 位推荐会员</span><ul>${kids.map(c=>node(c,next)).join('')}</ul>`:''}</li>`;}
  const roots=members.filter(m=>!m.inviterId||!byId.has(m.inviterId));return heading('推荐网络图','按推荐关系查看会员、订单和账户流水。')+`<div class="notice">全系统只保留推荐关系一条关系链。既有推荐关系如需更正，须填写原因并确认留痕。</div><section class="panel blue-line"><div class="network-toolbar"><span>推荐关系 · ${members.length} 位本地会员</span></div><div class="tree"><ul>${roots.map(m=>node(m)).join('')}</ul>${roots.length?'':empty('无可展示的根节点')}</div></section>`;}
function automationView(value){const last=value.last;return heading('自动任务','定时处理已开放的开奖和周期券任务。','<button class="button blue" data-manage-module="automation" data-manage-action="run">立即检查并执行</button><button class="button" data-refresh>刷新</button>')+`<div class="notice">${esc(value.note)}</div><section class="panel blue-line"><div class="panel-header">最近检查<small>${last?esc(new Date(last.checkedAt).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'})):'尚未检查'}</small></div><div class="detail-grid" style="padding:20px"><div>开奖：${last?.draws||0} 团</div><div>到期未成团：${last?.cancelled||0} 团</div><div>开奖待重试：${value.jobs.filter(j=>j.type==='draw'&&j.status==='retry').length} 项</div></div></section><section class="panel"><div class="panel-header">业务执行记录<small>最近100项；只保留开奖与周期券任务</small></div><div class="table-wrap"><table><thead><tr><th>类型</th><th>业务对象</th><th>状态</th><th>金额</th><th>最近检查</th><th>说明</th></tr></thead><tbody>${value.jobs.map(j=>`<tr><td>${j.type==='draw'?'开奖':'周期券'}</td><td>${link(j.targetKind,j.target_id)}</td><td>${badge(j.status)}</td><td>${money(j.amount)}</td><td>${esc(new Date(j.lastAt).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'}))}</td><td>${esc(j.error||j.note||'已保存结果')}</td></tr>`).join('')||'<tr><td colspan="6">暂无任务记录。</td></tr>'}</tbody></table></div></section>`;}

function settingsView(key,value){return heading(schema.management.settings[key].title,'配置同步到商城前端和商家后台。',`<button class="button blue" data-manage-module="${key}" data-manage-action="settings">编辑设置</button>`)+`<section class="panel"><div class="detail-grid" style="padding:20px">${schema.management.settings[key].fields.map(f=>`<div class="detail-field"><label>${esc(f.label)}</label><div>${esc(f.options?.[value[f.key]]||value[f.key]||'未填写')}</div></div>`).join('')}</div></section>`;}
function filterHTML(){
  const def=schema.modules[route],cols=def.columns;
  const options=(name,label,entries,value)=>`<label>${label} <select name="${name}"><option value="">全部</option>${entries.map(([key,title])=>`<option value="${esc(key)}" ${value===key?'selected':''}>${esc(title)}</option>`).join('')}</select></label>`;
  const field=schema.management.schemas[route]?.fields.find(f=>['state','status'].includes(f.key));
  const statusValues=route==='orders'?['unpaid','shipping','receiving','commenting','completed','cancelled','refunded']:route==='recharges'?['pending','paid','rejected','refund']:route==='userWithdrawals'?['created','successed','rejected','waitPayment','failPayment']:route==='settlements'?['pending','completed','rejected','reversed','unconfigured']:route==='draws'?['completed','cancelled','reversed']:route==='lotteryEntries'?['pending','completed','cancelled','reversed']:route==='lotteryGroups'?['running','success','drawn','failed','reversed']:field?.options?Object.keys(field.options):['pending','unconfigured'];
  let html=route==='dailyStats'?'':(cols.some(c=>['status','state','statusb'].includes(c))?options('status','状态',statusValues.map(k=>[k,schema.states[k]||k]),state):'')+options('source','数据来源',[['synthetic','虚构结构样本'],['local','本地联调数据']],source);
  if(cols.some(c=>['shop_id','shopId'].includes(c))||route==='shops')html+=options('shop','店铺',[...lookup.entries()].filter(([k])=>k.startsWith('shops/')).map(([k,v])=>[k.slice(6),v]),shop);
  if(cols.some(c=>['user_id','memberId','leader_id','ownerId'].includes(c)))html+=options('member','会员',[...lookup.entries()].filter(([k])=>k.startsWith('members/')).map(([k,v])=>[k.slice(8),v]),member);
  if(route==='members')html+=options('memberType','会员类型',[['merchant','商家会员'],['normal','普通会员']],memberKind);
  return `<form class="filters" id="filter-form">${html}<label>开始 <input name="from" type="date" value="${esc(from)}"></label><label>结束 <input name="to" type="date" value="${esc(to)}"></label><button class="button blue" type="submit">查询</button><button class="button" type="button" data-reset>重置</button></form>`;
}
function listView(data){const def=schema.modules[route];return heading(def.title+(trash?' · 回收站':''),'通过操作维护本地业务，点击关联字段查看上下游。',manager.toolbar(route,trash))+(route==='orders'?'<div class="notice amber">可在总后台创建订单'+(schema.management.allowLocalPaymentRecording===true?'、确认本地收款':'')+'、发货、收货和处理售后；同一订单同步到 <a href="/admin/#orders" target="_blank" rel="noopener">商家后台</a> 处理。</div>':route==='settlements'||route==='userWithdrawals'||route==='periods'?'<div class="notice amber">历史结算记录保留，开奖按现有规则执行；真实支付和打款未接入。</div>':'')+`<section class="panel blue-line">${route==='orders'?`<div class="tabs"><button data-state="" class="${!state?'active':''}">全部</button>${['unpaid','shipping','receiving','commenting','completed','cancelled'].map(k=>`<button data-state="${k}" class="${state===k?'active':''}">${schema.states[k]}</button>`).join('')}</div>`:''}<div class="toolbar"><button class="button" data-refresh>↻ 刷新</button><button class="button" data-export>↓ 导出当前页</button><span class="source-count">${esc(def.currency?schema.labels[def.currency]||def.currency:'')} ${data.total} 条</span><form class="search" id="search-form"><input name="q" placeholder="搜索名称 / ID / 业务来源" aria-label="搜索记录" value="${esc(q)}"><button class="button" type="submit">搜索</button></form></div>${filterHTML()}${table(data.rows,route,def.columns)}<div class="pager"><span>共 ${data.total} 条，每页 ${data.limit} 条</span><div><button class="button" data-page="${page-1}" ${page<=1?'disabled':''}>上一页</button><span>${page} / ${Math.max(1,Math.ceil(data.total/data.limit))}</span><button class="button" data-page="${page+1}" ${page*data.limit>=data.total?'disabled':''}>下一页</button></div></div></section><div class="source-id">原站路由：${esc(def.source)}</div>`;}
let currentRows=[];
function groupWorkbench(data){
  const create=(module,title)=>`<button class="button blue" data-manage-module="${module}" data-manage-action="create">${title}</button>`;
  const stages=[['商品资料','确认牙刷的价格、图片和库存后上架。',`<button class="button" data-manage-module="products" data-manage-id="group-toothbrush" data-manage-action="edit">编辑牙刷商品</button>`],['活动规则','新活动默认10单、1单中奖、40%抵扣券＋60%现金支付；补齐积分基数、推荐权益及活动日期。',create('lotteries','新增拼团活动')],['场次与期数','配置每日时间，再为团选择具体日期；关联期数用于查询归档。',create('timeSlots','新增每日时间')+' '+create('periods','新增期数')],['开团','选择启用活动、商品、团长和场次；系统只校验团长本人直推业绩V1–V7门槛，不再要求购买任何套餐，创建后冻结规则。',create('lotteryGroups','创建团')],['订单与参团','会员在“我的 → 立即参团”选地址下单，抵扣券抵扣后调起在线支付付清60%现金并参团。普通收款不能替代促销支付。',create('orders','创建本地订单')+' <a class="button" href="#orders">订单与收款</a>'],['开奖与奖励','10单立即开奖；九单退回抵扣券本金、现金原路退回并各发本单金额1%消费券，一单得商品和消费积分；团长获单笔售价5%的消费券+抵扣券。',`<button class="button" data-manage-module="automation" data-manage-action="run">检查开奖任务</button> <a class="button" href="#draws">开奖记录与冲回</a>`]];
  return heading('抽奖工作台','渔家乐抽奖的活动、场次、参团订单与开奖结果集中在这里管理。','<button class="button" data-refresh>刷新</button>')+
    '<div class="notice amber">本地联调：扣款、退款和奖励进入本机账户，尚未调用在线支付。新促销按40%抵扣券＋60%消费券支付；全平台消费积分按占比兑券，设置见抽奖数据中心。历史团按创建时冻结的规则保留。</div>'+
    `<section class="panel" style="padding:20px"><div style="display:flex;gap:24px;flex-wrap:wrap"><span>进行中 ${data.running} 团</span><span>已开奖 ${data.drawn} 团</span><span>未成团 ${data.failed} 团</span><span>待重试 ${data.retries} 项</span></div></section>`+
    groupOpeningSettings.render(data.openingRule)+
    `<section class="panel" style="padding:20px">${stages.map((s,i)=>`<div style="padding:12px 0;border-bottom:1px solid #eee"><strong>${i+1}. ${s[0]}</strong><p class="muted">${s[1]}</p>${s[2]}</div>`).join('')}</section>`+
    `<div class="heading-actions"><a class="button" href="#lotteries">活动</a><a class="button" href="#timeSlots">每日时间</a><a class="button" href="#periods">期数</a><a class="button" href="#lotteryGroups">全部团记录</a><a class="button" href="#lotteryEntries">参团明细</a><a class="button" href="#automation">任务状态</a></div>`+
    `<section class="panel" style="margin-top:20px">${table(data.rows,'lotteryGroups',['id','activity_id','need_num','join_num','session_date','expiresAt','status'])}</section>`;
}
async function render(){const run=++sequence;try{nav();let html;if(['dashboard','overview'].includes(route)){stats=await api('stats');html=route==='dashboard'?dashboard(stats):overview(stats);}else if(route==='groupWorkbench'){const [overview,openingRule]=await Promise.all([api('group-overview'),api('group-opening-rule')]);html=groupWorkbench({...overview,openingRule});}else if(route==='groupData')html=await groupDataPage.render();else if(route==='businessReports')html=await reportsPage.render();else if(route==='offlineStores')html=await offlineWorkspace.render();else if(route==='barter')html=await barterPage.render();else if(route==='merchants')html=await merchantsPage.render();else if(route==='printDevices')html=await printDevicesPage.render();else if(route==='referralRule')html=await referralSettingsPage.render();else if(route==='companyAccount'){// 流水与现金台账各带各的区间参数；漏掉 cash* 会让现金面板的「近七天/全部」点了没反应（请求永远按默认近三天走）。
const lq=new URLSearchParams({logLimit:'200',cashLimit:'200',cashDays:String(cashDays)});if(ledgerFrom||ledgerTo){if(ledgerFrom)lq.set('from',ledgerFrom);if(ledgerTo)lq.set('to',ledgerTo);}else lq.set('days',String(ledgerDays));if(cashFrom)lq.set('cashFrom',cashFrom);if(cashTo)lq.set('cashTo',cashTo);const [companyView,rootInvite,giftRule,grantView]=await Promise.all([api('company?'+lq),api('root-invitation').catch(()=>null),api('invite-reward').catch(()=>null),api('root-grants?'+issuancePanel.grantQuery()).catch(()=>null)]);html=companyAccountPage(companyView,rootInvite,issuancePanel.render({gift:giftRule,grants:grantView}));}else if(route==='accounts')html=await accountsView();else if(route==='suixingpay')html=heading('支付配置','配置平台默认收款，并核对随行付订单。')+sxfSettingsView(await api('suixingpay'),true);else if(route==='relations')html=relationView();else if(route==='network')html=networkView(await api('network'));else if(route==='automation')html=automationView(await api('automation/status'));else if(route.endsWith('Settings')){const key=route==='shopSettings'?'shop':route==='activitySettings'?'activity':'config';html=settingsView(key,await api('settings/'+key));}else {const params=new URLSearchParams({page,limit:10,q,status:state,shop,member,memberType:memberKind,source,from,to,trash:trash?1:0});const data=await api('records/'+route+'?'+params);currentRows=data.rows;html=listView(data);}if(run===sequence)$('#view').innerHTML=html;}catch(e){if(run===sequence)$('#view').innerHTML=`<div class="notice error">${esc(e.message)} <button class="button" data-refresh>重试</button></div>`;}}
const accountRoleLabels={admin:'管理员',merchant:'商家管理员',viewer:'只读监控',supply:'供应链中心',finance:'财务',ops:'运营中心',staff:'自定义权限'};
// 新增商家管理员时要选店铺：账号与店铺是绑定关系，决定了登录后能看到哪些数据
let accountShops=[],accountCatalog=[],accountPresets={},accountRows=[];
// 权限矩阵：勾「查看」能进模块，同时勾「可改」才有写权限。行数不多，直接全量渲染。
function permMatrixHtml(routes,write){
  const allow=new Set(routes||[]),mod=new Set(write||[]);
  return accountCatalog.map(g=>`<div class="perm-group"><div class="perm-group-title">${esc(g.group)}</div><div class="perm-list">${g.items.map(it=>`<label class="perm-item"><input type="checkbox" data-perm-route value="${esc(it.id)}" ${allow.has(it.id)?'checked':''}><span class="perm-name">${esc(it.name)}</span><input type="checkbox" data-perm-write value="${esc(it.id)}" ${mod.has(it.id)?'checked':''}><span class="perm-mod">可改</span></label>`).join('')}</div></div>`).join('');
}
async function accountsView(){
  const data=await api('accounts');
  accountShops=data.shops||[];accountCatalog=data.catalog||[];accountPresets=data.presets||{};accountRows=data.rows||[];
  const rows=data.rows.map(a=>{
    // 自己那一行不给停用：停用会把自己踢出去，用顶部「修改密码」才是正路。
    const permBtn=data.canManage&&!a.permissions.fixed?` <button class="button compact" data-account-perms="${esc(a.username)}">调整权限</button>`:'';
    const actions=data.canManage&&!a.self?`<div class="row-actions">${permBtn}<button class="button compact" data-account-reset="${esc(a.username)}">重设密码</button><button class="button compact" data-account-status="${esc(a.username)}" data-account-next="${a.status==='normal'?'disabled':'normal'}">${a.status==='normal'?'停用':'启用'}</button></div>`:(permBtn||'<span class="muted">—</span>');
    // 商家管理员的店铺绑定直接在行内改：换店等于换数据边界，提交后旧会话会被服务端踢掉。
    const shopCell=a.role==='merchant'
      ? `<select data-account-shop="${esc(a.username)}"><option value="">（未绑定）</option>${(data.shops||[]).map(s=>`<option value="${esc(s.id)}" ${s.id===a.shopId?'selected':''}>${esc(s.name)}${s.status==='hidden'?' · 已停用':''}</option>`).join('')}</select>`
      : '<span class="muted">—</span>';
    return `<tr><td><strong>${esc(a.username)}</strong>${a.self?'<span class="muted"> · 当前登录</span>':''}${a.primary?'<span class="muted"> · 主账号</span>':''}</td><td><span class="role-tag ${esc(a.role)}">${esc(a.roleLabel)}</span><div class="perm-summary">${esc(a.permissionLabel||'')}</div></td><td>${shopCell}</td><td><span class="badge ${a.status==='normal'?'local':'cancelled'}">${esc(a.statusLabel)}</span></td><td class="actions-cell">${actions}</td></tr>`;
  }).join('');
  return heading('后台账号','每个账号单独配权限：能看哪几个模块、其中哪几个能改，都在「调整权限」里勾。','<button class="button blue" data-account-create>＋ 新增账号</button>')+
    '<div class="notice amber">新增账号时先选岗位：供应链中心／财务／运营中心会一键套上预设勾选，之后可以单独增减；选「自定义权限」则完全自己勾。勾上「查看」就能进这个模块，再勾「可改」才有增删改权限——只勾查看就是只读。<strong>服务端按勾选结果拦接口</strong>，不是只把菜单藏起来，绕过页面直接调接口同样 403。店铺配置（支付、风火递、运费策略）和会员管理默认谁都不给，需要时单独勾给某个人。管理员、商家管理员、只读监控是固定权限，不走勾选。</div>'+
    `<section class="panel blue-line"><div class="toolbar"><span class="source-count">共 ${data.rows.length} 个后台账号 · 平台管理员 ${data.activeAdmins} 个</span></div><div class="table-wrap"><table><thead><tr><th>账号</th><th>权限</th><th>绑定店铺</th><th>状态</th><th class="actions-head">操作</th></tr></thead><tbody>${rows||'<tr><td colspan="5">暂无账号</td></tr>'}</tbody></table></div></section>`;
}
function randomPassword(){
  const bytes=crypto.getRandomValues(new Uint8Array(9));
  return 'ky'+[...bytes].map(b=>b.toString(36).padStart(2,'0')).join('').slice(0,14);
}
function accountManager(){
  if(accountDialog)return accountDialog;
  const dialog=document.createElement('dialog');dialog.id='account-dialog';dialog.className='password-dialog';
  dialog.innerHTML='<header class="password-header"><h2 id="account-title">新增账号</h2><button type="button" data-account-close aria-label="关闭">×</button></header>'+
    '<form id="account-form"><p class="password-hint" id="account-hint"></p><fieldset class="password-fields">'+
    '<label data-account-role>岗位<select name="role"><option value="staff">自定义权限 · 完全按下面勾选</option><option value="supply">供应链中心 · 商品、类目、库存、物流、发货</option><option value="finance">财务 · 对账、提现、退款、套餐核销对账</option><option value="ops">运营中心 · 交易、营销、内容、门店、推广</option><option value="viewer">只读监控 · 全部模块只能看不能改</option><option value="merchant">商家管理员 · 只能进商家后台，不能进总后台</option><option value="admin">管理员 · 全部模块全部可改</option></select></label>'+
    '<label data-account-shop hidden>绑定店铺<select name="shopId"></select><small style="margin:0">商家管理员只看到这家店的商品、订单、售后与统计</small></label>'+
    '<label data-account-username>账号<input name="username" autocomplete="off" required minlength="3" maxlength="32" placeholder="小写字母开头，3–32 位"></label>'+
    '<label data-account-password>密码<input name="password" autocomplete="new-password" type="text" required minlength="8" maxlength="128"><small>8–128 位，创建或重设后不会再显示。可点下方按钮生成随机密码再复制给对方。</small></label>'+
    '<label data-account-confirm>确认密码<input name="confirmPassword" autocomplete="new-password" type="text" required minlength="8" maxlength="128"></label>'+
    '</fieldset>'+
    '<fieldset class="password-fields perm-fieldset" data-account-perms-field hidden><legend>能看到哪些模块（勾「可改」才有修改权限）</legend><div class="perm-matrix" data-perm-matrix></div></fieldset>'+
    '<button type="button" class="button password-generate" data-account-generate>生成随机密码</button><p id="account-error" class="password-error" role="alert"></p>'+
    '<div class="password-actions"><button type="button" data-account-close>取消</button><button type="submit" class="password-primary">保存</button></div></form>';
  document.body.append(dialog);
  const form=dialog.querySelector('form'),error=dialog.querySelector('#account-error');
  const permsField=dialog.querySelector('[data-account-perms-field]'),matrix=dialog.querySelector('[data-perm-matrix]');
  let mode='create',target='',busy=false,seed={routes:[],write:[]};
  const setPerms=(routes,write)=>{matrix.innerHTML=permMatrixHtml(routes,write);};
  const readPerms=()=>({routes:[...matrix.querySelectorAll('[data-perm-route]:checked')].map(x=>x.value),write:[...matrix.querySelectorAll('[data-perm-write]:checked')].map(x=>x.value)});
  const isFlexible=role=>['supply','finance','ops','staff'].includes(role);
  const hintFor=(role,reset)=>reset?'重设后该账号的所有登录会话立即失效，需要用新密码重新登录。':role==='admin'?'管理员可以修改全部数据，也能管理其他账号，并可进入总后台。':role==='merchant'?'商家管理员可以改本店铺的商品、订单、发货、退款与店铺设置，但只能进商家后台；总后台一律进不去。':role==='staff'?'自定义权限：勾上哪个模块就能进那个模块，再勾「可改」才有增删改权限。下面已列出全部模块。':role==='supply'?'供应链中心预设：商品发布与上下架、类目、库存、运费模板、套餐模板与核销点，商品订单可看可发货。下面可以再增减。':role==='finance'?'财务预设：对账单、商家提现、退款处理、推广奖励流水、留存台账、套餐核销对账。商品订单只读。下面可以再增减。':role==='ops'?'运营中心预设：订单发货与售后、评价、拼团与抽奖、短视频、优惠券、店铺装修、线下门店、公告、推广服务。下面可以再增减。':'只读监控账号登录后只能查看与导出数据，不能做任何修改。';
  const fill=(username='',nextMode='create',preset=null)=>{
    mode=nextMode;
    const reset=nextMode==='reset',perm=nextMode==='permissions';
    form.reset();error.textContent='';
    form.elements.username.closest('label').hidden=Boolean(username);
    // 隐藏的输入框若还带 required，浏览器会静默拦下提交（控制台只报 not focusable，
    // 页面上什么都不显示），表现就是「点保存没反应」。重设密码/改权限时账号已知，
    // 必须放开 required 并把值补上，否则整个表单永远提交不出去。
    form.elements.username.required=!username;
    form.elements.username.value=username||'';
    form.elements.role.closest('label').hidden=Boolean(username);
    dialog.querySelector('[data-account-password]').hidden=perm;
    dialog.querySelector('[data-account-confirm]').hidden=perm;
    dialog.querySelector('[data-account-generate]').hidden=perm;
    // 改权限不填密码，两个框隐藏但 required 还挂着，同样会让提交无声失败
    form.elements.password.required=!perm;
    form.elements.confirmPassword.required=!perm;
    form.elements.shopId.closest('label').hidden=Boolean(username)||form.elements.role.value!=='merchant';
    dialog.querySelector('#account-title').textContent=perm?'调整权限 · '+username:reset?'重设密码 · '+username:'新增账号';
    dialog.querySelector('#account-hint').textContent=perm?'勾「查看」就能进这个模块，再勾「可改」才有增删改权限。保存后对这个账号立即生效，不需要重新登录。':hintFor(form.elements.role.value,reset);
    const showPerm=perm||(!username&&isFlexible(form.elements.role.value));
    permsField.hidden=!showPerm;
    if(perm) setPerms(preset?.routes||[],preset?.write||[]);
    else if(showPerm){const p=accountPresets[form.elements.role.value];setPerms(p?p.routes:[],p?p.write:[]);}
  };
  dialog.addEventListener('click',e=>{if(e.target.closest('[data-account-close]')&&!busy)dialog.close();});
  // 勾了「可改」必自动勾上「查看」；取消「查看」则连带取消「可改」，避免出现「能改但看不到」的矛盾状态
  dialog.addEventListener('change',e=>{
    const id=e.target.value;
    if(e.target.matches('[data-perm-write]')&&e.target.checked){const r=matrix.querySelector(`[data-perm-route][value="${id}"]`);if(r)r.checked=true;}
    if(e.target.matches('[data-perm-route]')&&!e.target.checked){const w=matrix.querySelector(`[data-perm-write][value="${id}"]`);if(w)w.checked=false;}
  });
  form.elements.role.addEventListener('change',()=>{const reset=form.elements.username.closest('label').hidden&&mode==='reset';dialog.querySelector('#account-hint').textContent=hintFor(form.elements.role.value,reset);form.elements.shopId.closest('label').hidden=reset||form.elements.role.value!=='merchant';const show=isFlexible(form.elements.role.value);permsField.hidden=!show;if(show){const p=accountPresets[form.elements.role.value];setPerms(p?p.routes:[],p?p.write:[]);}});
  dialog.querySelector('[data-account-generate]').addEventListener('click',()=>{const p=randomPassword();form.elements.password.value=p;form.elements.confirmPassword.value=p;form.elements.password.focus();form.elements.password.select();toast('已生成随机密码，请复制后转交');});
  form.addEventListener('submit',async e=>{
    e.preventDefault();if(busy)return;error.textContent='';
    const input=Object.fromEntries(new FormData(form));
    if(mode!=='permissions'&&input.password!==input.confirmPassword){error.textContent='两次密码不一致';form.elements.confirmPassword.focus();return;}
    busy=true;const submit=dialog.querySelector('[type="submit"]');submit.disabled=true;const label=submit.textContent;submit.textContent='正在保存…';
    try{
      if(mode==='permissions'){
        const perms=readPerms();
        if(!perms.routes.length)throw new Error('至少要勾一个模块，否则这个账号登录后什么都看不到');
        await api('accounts/'+encodeURIComponent(target)+'/permissions','PUT',perms);
        dialog.close();toast('权限已更新');await render();
      }else if(mode==='create'){
        if(input.role==='merchant'&&!input.shopId){error.textContent='商家管理员必须绑定一个店铺';return;}
        const payload={username:input.username,password:input.password,role:input.role,shopId:input.shopId||undefined};
        if(isFlexible(input.role))payload.permissions=readPerms();
        await api('accounts','POST',payload);
        dialog.close();toast(isFlexible(input.role)?'账号已创建，按勾选授权':input.role==='admin'?'管理员账号已创建':'监控账号已创建');await render();
      }else{
        await api('accounts/'+encodeURIComponent(target)+'/password','POST',{password:input.password});
        dialog.close();toast('密码已重设');await render();
      }
    }catch(failure){error.textContent=failure.message;}
    finally{busy=false;submit.disabled=false;submit.textContent=label;}
  });
  accountDialog={open:(nextMode,username='',perms=null)=>{target=username;form.elements.shopId.innerHTML='<option value="">（请选择店铺）</option>'+accountShops.map(s=>`<option value="${esc(s.id)}">${esc(s.name)}${s.status==='hidden'?' · 已停用':''}</option>`).join('');fill(nextMode==='create'?'':username,nextMode,perms);dialog.showModal();const focusEl=nextMode==='permissions'?matrix.querySelector('input'):form.elements[nextMode==='create'?'username':'password'];focusEl&&focusEl.focus();}};
  return accountDialog;
}
function promotionResultText(r){if(r.goods)return '商品＋消费积分 '+accountText(r.points.units/10000)+'（兑换待配置）';return ['currency_cny','currency_xfq'].map(c=>esc(schema.management.accounts[c])+': '+accountText([...(r.principal||[]),...(r.credits||[])].filter(x=>x.currency===c).reduce((n,x)=>n+x.units,0)/10000)).join('<br>');}
function recordName(kind,row){return kind==='orders'?row.id:row.name||row.shopname||row.memberName||row.id;}
async function detail(kind,id){const data=await api('record/'+encodeURIComponent(kind)+'/'+encodeURIComponent(id));const row=data.row;const moduleKey=data.kind==='shops'?'shops':data.kind==='tenants'?'tenants':Object.entries(schema.modules).find(([,d])=>d.kind===data.kind)?.[0];$('#detail-title').textContent=recordName(kind,row)+' · 记录详情';const exchangeHidden=data.kind==='platformReportingExchanges'?['units','scale','requestId','tenantId','memberName','debitLogId','creditLogId','id','name','source','updatedAt']:[];const keys=Object.keys(row).filter(k=>!exchangeHidden.includes(k)&&!['items','address','skus','deleted','version','image','content','description','candidates','results','winners','funding','algorithm','commitment'].includes(k));$('#detail-body').innerHTML=`${badge(row.source==='synthetic'?'synthetic':'local')} <span class="muted">${esc(row.id)}</span>${moduleKey?manager.buttons(moduleKey,row):''}${row.results?`<h3 class="section-title">开奖与奖励结果</h3><div class="table-wrap"><table><thead><tr><th>会员</th><th>订单</th><th>中奖</th><th>奖励</th></tr></thead><tbody>${row.results.map(r=>`<tr><td>${link('members',r.user_id)}</td><td>${link('orders',r.order_id)}</td><td>${badge(r.win)}</td><td>${['consumer-promotion-v2','consumer-promotion-v3'].includes(row.policy?.model)?promotionResultText(r):money(r.rewardCents/100)}</td></tr>`).join('')}</tbody></table></div>`:''}<div class="detail-grid">${keys.map(key=>`<div class="detail-field"><label>${esc(data.kind==='platformReportingExchanges'&&key==='amount'?'扣减算力积分':schema.labels[key]||key)}</label><div>${cell(row,key,data.kind)}</div></div>`).join('')}</div>${row.address?`<h3 class="section-title">收货信息</h3><p>${esc(row.address.name)} · ${esc(row.address.phone)} · ${esc(row.address.address)}</p>`:''}${row.items?`<h3 class="section-title">订单商品快照</h3><div class="table-wrap"><table><thead><tr><th>商品</th><th>规格</th><th>单价</th><th>数量</th></tr></thead><tbody>${row.items.map(i=>`<tr><td>${link('products',i.productId,i.name)}</td><td>${esc(i.skuName||'默认')}</td><td>${money(i.unitCents/100)}</td><td>${i.quantity}</td></tr>`).join('')}</tbody></table></div>`:''}${row.skus?.length?`<h3 class="section-title">商品规格</h3><div class="field-list">${row.skus.map(s=>`<code>${esc(s.name)} / ${money(s.price)} / 库存 ${s.stock}</code>`).join('')}</div>`:''}${row.commitment?`<details class="draw-proof"><summary>查看开奖校验信息</summary><p>候选名单校验值：${esc(row.commitment)}</p><p>随机方法：${esc(row.algorithm)}</p></details>`:''}<h3 class="section-title">关联记录 <span class="source-count">${data.links.length} 条</span></h3><div class="link-grid">${data.links.length?data.links.map(l=>`<button class="related-link" data-record-kind="${esc(l.kind)}" data-record-id="${esc(l.id)}">${esc(l.title)}<small>${esc(l.label)} · ${esc(l.kind)} · ${l.direction==='in'?'引用本记录':'本记录引用'}</small></button>`).join(''):'<span class="muted">尚无关联记录。</span>'}</div>`;if(!$('#detail').open)$('#detail').showModal();}
async function loadLookups(){const [members,shops]=await Promise.all([api('network'),api('records/shops?limit=100')]);lookup.clear();for(const m of members.members)lookup.set('members/'+m.id,m.name);for(const s of shops.rows)lookup.set('shops/'+s.id,s.shopname);}
async function refreshManagement(){if($('#detail').open)$('#detail').close();await loadLookups();await render();}
async function start(){const me=await api('me','GET',undefined,'admin');
// 商家管理员只能待在商家后台：直连总后台一律送回 /admin/（接口层另有 403 硬拦）。
if(me.role==='merchant'){location.replace('/admin/');return;}
readOnly=me.role==='viewer';schema=await api('schema');schema.menu.push({title:'线下门店',items:[['offlineStores','线下门店经营']]});
schema.menu.push({title:'易货交易',items:[['barter','易货专区']]});
schema.menu.push({title:'打印设备',items:[['printDevices','门店打印机']]});
schema.menu.push({title:'账务对账',items:[['companyAccount','渔洲易选总账号']]});
// 账号管理只给管理员:只读账号连这一页的菜单都不出现(手输 hash 也会在 setRoute 被挡回控制台)
if(!readOnly)schema.menu.push({title:'系统设置',items:[['accounts','后台账号']]});
document.body.classList.toggle('readonly',readOnly);
if(!manager)manager=createManager({schema,api,esc,toast,refresh:refreshManagement});
$('#username').textContent=me.username+' · '+(readOnly?'只读监控':'平台管理');
const panel=document.querySelector('.user-panel');if(panel){panel.querySelector('strong').textContent=readOnly?'只读监控':'平台管理';panel.querySelector('.avatar').textContent=readOnly?'监':'管';}
if(readOnly&&!document.querySelector('.readonly-banner'))$('#view').insertAdjacentHTML('beforebegin','<div class="readonly-banner" role="status"><strong>只读监控账号</strong> · 可以查看全部数据和导出，不能新增、修改、删除或审核</div>');
if(!readOnly)document.querySelector('.readonly-banner')?.remove();
if(readOnly&&!window.__readOnlyGuard){window.__readOnlyGuard=true;document.addEventListener('click',event=>{const target=event.target.closest('[data-manage-action],[data-manage-module],[data-off-order-action],[data-off-detail-action],[data-off-edit-store],[data-off-edit-product],[data-print-test],[data-print-reprint],[data-print-edit],[data-print-del],[data-barter-price],[data-product-toggle],[data-product-payment],[data-account-create],[data-account-reset],[data-account-status],[data-account-perms],[data-pr-pick]');if(!target)return;event.preventDefault();event.stopPropagation();toast('只读监控账号不能执行修改操作');},true);}
await loadLookups();$('#app').hidden=false;$('#login').hidden=true;setRoute();}
document.addEventListener('platform-trash',e=>{if(e.detail.module===route){trash=!trash;page=1;render();}});
function reset(){trash=false;page=1;q='';state='';shop='';member='';memberKind='';source='';from='';to='';}
function setRoute(){
  let next=location.hash.slice(1)||(embed?'groupWorkbench':'dashboard');
  if(embed&&!embedRoutes.has(next))next='groupWorkbench';
  if(!titles[next]&&!schema.modules[next])next=embed?'groupWorkbench':'dashboard';
  if(embed&&location.hash.slice(1)!==next)history.replaceState(null,'','#'+next);
  if(!embed&&readOnly&&next==='accounts'){location.hash='dashboard';return;}
  if(next!==route){reset();route=next;}
  if(!opened.includes(route)){opened.push(route);if(opened.length>7)opened.splice(1,1);}
  render();
}
// 行内改绑店铺：换店等于换数据边界，服务端会顺手踢掉该账号的旧会话
document.addEventListener('change',async e=>{
  const select=e.target.closest('[data-account-shop]');
  if(!select)return;
  const username=select.dataset.accountShop;
  try{
    await api('accounts/'+encodeURIComponent(username)+'/shop','POST',{shopId:select.value||''});
    toast('店铺绑定已更新，该账号需重新登录才生效');
  }catch(error){toast(error.message);}
  await render();
});
document.addEventListener('click',async e=>{const b=e.target.closest('[data-account-create],[data-account-reset],[data-account-status],[data-account-perms]');if(!b)return;
  try{
    if(b.hasAttribute('data-account-create')){accountManager().open('create');return;}
    if(b.dataset.accountReset){accountManager().open('reset',b.dataset.accountReset);return;}
    if(b.dataset.accountPerms){const row=accountRows.find(a=>a.username===b.dataset.accountPerms);accountManager().open('permissions',b.dataset.accountPerms,row?row.permissions:null);return;}
    const username=b.dataset.accountStatus,next=b.dataset.accountNext;
    if(next==='disabled'&&!confirm('停用后该账号立即退出登录，且无法再登录。确定停用 '+username+'？'))return;
    await api('accounts/'+encodeURIComponent(username)+'/status','POST',{status:next});
    toast(next==='disabled'?'账号已停用':'账号已启用');await render();
  }catch(error){toast(error.message);}
});
document.addEventListener('click',async e=>{const b=e.target.closest('button,a');if(!b)return;try{if(b.dataset.recordKind)await detail(b.dataset.recordKind,b.dataset.recordId);else if('refresh'in b.dataset)await render();else if('reset'in b.dataset){reset();await render();}else if('state'in b.dataset){state=b.dataset.state;page=1;await render();}else if(b.dataset.orderState){e.preventDefault();if(route!=='orders'){route='orders';reset();location.hash='orders';}state=b.dataset.orderState;await render();}else if(b.dataset.page){page=Number(b.dataset.page);await render();}else if('export'in b.dataset){const blob=new Blob([JSON.stringify({module:route,source:'本地数据',rows:currentRows},null,2)],{type:'application/json'});const href=URL.createObjectURL(blob);const a=document.createElement('a');a.href=href;a.download='fhboss-platform-'+route+'.json';a.click();URL.revokeObjectURL(href);toast('已导出当前页');}}catch(e){toast(e.message);}});
// 最近记账流水：折叠状态与快捷区间。render() 每次整块覆盖 #view，DOM 自己的展开态留不住，只能记在模块变量里。
// 这里读的是点击前的 open（默认动作在事件派发结束后才生效），所以取反才是点击后的状态。
document.addEventListener('click',async e=>{
  const summary=e.target.closest('#ledger-panel>summary');
  if(summary){ledgerOpen=!summary.parentElement.open;return;}
  const quick=e.target.closest('[data-ledger-days]');
  if(!quick)return;
  ledgerDays=Number(quick.dataset.ledgerDays)||0;ledgerFrom='';ledgerTo='';ledgerOpen=true;await render();
});
// 现金台账：和流水一样折叠 + 时间筛选，但区间状态完全独立（各查各的，互不覆盖）。
document.addEventListener('click',async e=>{
  const summary=e.target.closest('#cash-panel>summary');
  if(summary){cashOpen=!summary.parentElement.open;return;}
  const quick=e.target.closest('[data-cash-days]');
  if(!quick)return;
  cashDays=Number(quick.dataset.cashDays)||0;cashFrom='';cashTo='';cashOpen=true;await render();
});
document.addEventListener('submit',async e=>{if(e.target.id==='search-form'){e.preventDefault();q=new FormData(e.target).get('q').trim();page=1;await render();}if(e.target.id==='ledger-form'){e.preventDefault();const f=new FormData(e.target);const nextFrom=f.get('from')||'',nextTo=f.get('to')||'';ledgerFrom=nextFrom;ledgerTo=nextTo;// 两端都留空＝不限时间，与表单上的提示保持一致
if(!nextFrom&&!nextTo)ledgerDays=0;ledgerOpen=true;await render();}if(e.target.id==='cash-form'){e.preventDefault();const f=new FormData(e.target);const nextFrom=f.get('from')||'',nextTo=f.get('to')||'';cashFrom=nextFrom;cashTo=nextTo;// 两端都留空＝不限时间，与表单上的提示保持一致
if(!nextFrom&&!nextTo)cashDays=0;cashOpen=true;await render();}if(e.target.id==='filter-form'){e.preventDefault();const f=new FormData(e.target);state=f.get('status')||'';source=f.get('source')||'';shop=f.get('shop')||'';member=f.get('member')||'';memberKind=f.get('memberType')||'';from=f.get('from')||'';to=f.get('to')||'';page=1;await render();}});
$('#login-form').addEventListener('submit',async e=>{e.preventDefault();$('#login-error').textContent='';try{const f=new FormData(e.target);await api('login','POST',{username:f.get('username'),password:f.get('password')},'admin');e.target.elements.password.value='';await start();}catch(e){$('#login-error').textContent=e.message;}});
$('#close-detail').addEventListener('click',()=>$('#detail').close());$('#collapse').addEventListener('click',()=>document.body.classList.toggle('collapsed'));$('#menu-search').addEventListener('input',e=>filterMenu(e.target.value.trim()));$('#logout').addEventListener('click',async()=>{await api('logout','POST',{},'admin');showLogin();});window.addEventListener('hashchange',()=>{if(schema)setRoute();});start().catch(()=>showLogin());

bindSxfSettings(api, render, toast);
