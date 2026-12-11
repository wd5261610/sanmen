import { paymentFields, canConfigurePayment, refreshPaymentFields } from '../admin/product-sale.mjs';
import { productImagesField, readProductImages, productMainImagesField, readProductMainImages, refreshProductImages, installProductImages, installSkuGalleries, skuMainImagesField, skuDetailImagesField } from '../admin/product-media.mjs';
import { submittedDetails } from '../admin/submitted-details.mjs';
import { lotteryDateField, lotteryLegacyHint, initializeLotteryForm, refreshLotteryForm, collectLotteryInput } from './lottery-form.mjs';
export function createManager({schema,api,esc,toast,refresh}) {
  const config=schema.management,forms=config.schemas,cache=new Map(),referenceCache=new Map();
  let context,requestId,busy=false;
  const dialog=document.createElement('dialog');dialog.id='manage-dialog';
  dialog.innerHTML='<header><h2 id="manage-title"></h2><button type="button" data-manage-close aria-label="关闭管理窗口">×</button></header><form id="manage-form"><div id="manage-body"></div><div id="manage-error" class="error" role="alert"></div><footer class="form-footer"><button type="button" class="button" data-manage-close>取消</button><button type="submit" class="button blue" id="manage-save">保存</button></footer></form>';
  document.body.append(dialog);
  installProductImages({ upload: base64 => api('upload', 'POST', { base64 }, 'admin'), toast });
  installSkuGalleries({ upload: base64 => api('upload', 'POST', { base64 }, 'admin'), toast });
  const el=id=>dialog.querySelector('#'+id);
  const button=(module,id,action,title,extra='')=> {
    if(action==='adjust'&&config.allowAccountAdjustment!==true||action==='confirm-payment'&&config.allowLocalPaymentRecording!==true)return '';
    return `<button class="button compact ${extra}" data-manage-module="${esc(module)}" data-manage-id="${esc(id||'')}" data-manage-action="${esc(action)}">${esc(title)}</button>`;
  };
  /** 部分退款：只读取界面上的勾选与件数，金额一律由服务端按单价重算 */
  function partialSelection(){
    const rows=[...dialog.querySelectorAll('tr[data-pr-unit]')],items=[];let cents=0;
    for(const tr of rows){
      const picked=tr.querySelector('[data-pr-pick]')?.checked;
      const left=Number(tr.dataset.prLeft||0);
      const qty=picked?Math.max(0,Math.min(left,Math.floor(Number(tr.querySelector('[data-pr-qty]')?.value||0)))):0;
      if(qty>0){items.push({productId:tr.dataset.prProduct,skuId:tr.dataset.prSku||'',quantity:qty});cents+=qty*Number(tr.dataset.prUnit||0);}
    }
    return {items,cents};
  }
  function refreshPartialTotal(){
    const box=el('manage-partial-total');if(!box)return;
    const {items,cents}=partialSelection(),order=context?.order||{};
    const leftCents=Math.max(0,Number(order.totalCents||0)-Number(order.refundedCents||0));
    const leftQty=(order.items||[]).reduce((n,i)=>n+Number(i.quantity||0),0)-Object.values(order.refundedItems||{}).reduce((n,v)=>n+Number(v||0),0);
    const total=items.reduce((n,i)=>n+i.quantity,0);
    box.textContent=!total?'未选择商品':total>=leftQty?`整单退（含运费）：¥ ${(leftCents/100).toFixed(2)}`:`部分退款：¥ ${(cents/100).toFixed(2)}`;
  }
  const names={approve:'确认入账',partial:'部分退款',reject:'拒绝',sync:'查询退款结果',retry:'重新发起退款',reverse:'冲回充值',execute:'执行手工结算','mark-paid':'登记已打款',fail:'登记打款失败',close:'结束团','confirm-payment':'本地确认收款',ship:'发货',receive:'确认收货',complete:'完成订单',cancel:'取消订单',refund:'发起售后','update-address':'修改收货信息','update-note':'修改备注','update-shipping':'修改物流',review:'审核通过'};
  function toolbar(module,trash=false) {
    if(trash)return button(module,'','trash','返回列表');
    let html=forms[module]?button(module,'','create','＋ 新增','blue'):module==='orders'?button(module,'','create','＋ 创建订单','blue'):'';
    if(schema.modules[module]?.kind==='platformCurrencyLogs'||module==='members')html+=button(module,'','adjust','账户调整');
    if(forms[module]&&!forms[module].createOnly)html+=button(module,'','trash','回收站');
    return html;
  }
  function buttons(module,row) {
    cache.set(module+'/'+row.id,row);let html='';
    if(row.deleted)return button(module,row.id,'restore','恢复');
    const mutable=!(module==='lotteryGroups'&&row.drawPolicy)&&!(module==='lotteryEntries'&&row.status!=='pending');
    if(forms[module]&&!forms[module].createOnly&&mutable)html+=button(module,row.id,'edit','编辑');
    if(module==='members')html+=button(module,row.id,'adjust','账户调整');
    if(module==='products')html+=`<button class="button compact" data-product-toggle="${esc(row.id)}">${row.status==='normal'?'下架':'上架'}</button>${canConfigurePayment(row)?`<button class="button compact" data-product-payment="${esc(row.id)}">支付比例</button>`:''}`;
    if(forms[module]&&!forms[module].createOnly&&mutable)html+=button(module,row.id,'archive','回收');
    let actions=[];
    if(module==='orders'&&row.source!=='synthetic') {
      actions={unpaid:['confirm-payment','cancel','update-address'],shipping:['ship','refund','update-address'],receiving:['receive','refund','update-shipping'],commenting:['complete','refund'],completed:['refund']}[row.state]||[];if(row.promotionGroupId||['consumption-50-50','consumption-voucher-wechat-v1','discover-product-accounts','discover-voucher-wechat-v1'].includes(row.paymentPolicy?.model))actions=actions.filter(a=>a!=='confirm-payment');actions.push('update-note');if(row.reviewStatus==='pending')actions.unshift('review');if(row.state==='shipping'&&row.fulfillment==='pickup')actions=actions.filter(a=>a!=='ship');
    }
    // 待发货订单：一个「发货」按钮搞定 —— 有运单号直接转待收货，没有就让风火递取号出纸。
    // 供应链代发单不出现按钮：货在全境云仓里，面单由供应商出，我们只等回传单号。
    if(module==='orders'&&row.state==='shipping'&&row.fulfillment!=='pickup'){
      const supplierOrder=row.supplier===true||Boolean(row.supplierOrder);
      html+=supplierOrder?'<span class="muted" style="font-size:11px">供应链直发</span>':`<button class="button compact" data-manage-ship="${esc(row.id)}">发货</button>`;
    }
    if(module==='orders'&&row.id) html+=`<a class="button compact" href="/api/admin/orders/${encodeURIComponent(row.id)}/evidence" target="_blank" rel="noopener">凭证</a>`;
    if(module==='refunds')actions=row.status==='pending'?(row.type==='refund'?['approve','partial','reject']:['approve','reject']):row.status==='refunding'?['sync','retry']:[];
    if(row.source!=='synthetic') {
      if(module==='recharges')actions=row.status==='pending'?['approve','reject']:row.status==='paid'&&row.posted?['reverse']:[];
      if(module==='userWithdrawals')actions={created:['approve','reject'],waitPayment:['mark-paid','fail','reject'],failPayment:['mark-paid','reject']}[row.status]||[];
      if(module==='settlements')actions=row.statusb==='pending'?(row.mode==='automatic-dividend'?['reject']:['execute','reject']):row.statusb==='completed'?['reverse']:[];
    }
    if(module==='lotteryGroups'&&row.status==='running'&&!row.drawPolicy)actions=['close'];
    if(module==='draws'&&row.status==='completed')actions=['reverse'];
    // 订单的 ship 走表单（手填快递公司 + 运单号），和右边那个「发货」快捷按钮区分开：
    // 快捷按钮没有运单号时由风火递自动取号，这个表单是用已有的单号直接落状态。
    return `<div class="row-actions">${html}${actions.map(a=>button(module,row.id,a,module==='orders'&&a==='ship'?'填单号发货':module==='draws'&&a==='reverse'?'冲回开奖奖励':module==='settlements'&&a==='reverse'?'冲回结算':module==='userWithdrawals'&&a==='approve'?'审核通过':module==='refunds'&&a==='approve'?'同意退款':names[a]||a)).join('')}</div>`;
  }
  const t=(key,label,extra={})=>({key,label,type:'text',...extra}),n=(key,label,extra={})=>({key,label,type:'number',min:0,...extra}),select=(key,label,options,extra={})=>({key,label,type:'select',options,...extra});
  const reason=t('reason','操作原因',{type:'textarea',required:true});
  const refs={user_id:'members',memberId:'members',productId:'products'};
  function skuRow(s={}) {const image=esc(s.image||'');return `<div class="sku-line" data-sku-id="${esc(s.id||crypto.randomUUID())}"><input type="hidden" data-sku="image" value="${image}">${skuMainImagesField(s)}<label>规格名称<input data-sku="name" value="${esc(s.name||'')}" required></label><label>价格<input data-sku="price" type="number" min="0" step="0.01" value="${esc(s.price??'')}" required></label><label>库存<input data-sku="stock" type="number" min="0" step="1" value="${esc(s.stock||0)}" required></label><button class="button" type="button" data-remove-line>移除</button>${skuDetailImagesField(s)}</div>`;}
  /** 快递公司下拉：取值必须是微信运力 ID（SF/ZTO…），不能填中文名，否则上报会被拒 */
  const fallbackCouriers=[['SF','顺丰速运'],['ZTO','中通快递'],['YTO','圆通速递'],['STO','申通快递'],['YD','韵达速递'],['JTSD','极兔速递'],['EMS','邮政EMS'],['ZTOKY','中通快运'],['DBL','德邦快递'],['JD','京东物流']];
  async function courierField(f,row,esc) {
    const attrs=`name="carrier" ${f.required?'required':''}`;
    let list=[],source='',error='';
    try { const data=await api('shipping/couriers'); list=data.list||[]; source=data.source||''; error=data.error||''; }
    catch(e) { error=e.message; }
    const current=String(row.carrier||'');
    const matched=list.some(c=>c.id===current) ? current : (list.find(c=>c.name===current)?.id||'');
    const options=list.map(c=>`<option value="${esc(c.id)}" ${c.id===matched?'selected':''}>${esc(c.name)}</option>`).join('');
    const hint=error?`<small>运力列表加载失败，已切换为手工填写：${esc(error)}</small>`
      :`<small>提交的是微信运力 ID${source==='wechat'?'（实时取自微信）':'（内置常用表）'}；列表外的公司请走自提或后台补录。</small>`;
    const control=list.length
      ? `<select ${attrs}><option value="">请选择快递公司</option>${options}</select>`
      : `<input ${attrs} type="text" list="courier-fallback" value="${esc(current)}" placeholder="如 SF / ZTO"><datalist id="courier-fallback">${fallbackCouriers.map(([id,name])=>`<option value="${esc(id)}">${esc(name)}</option>`).join('')}</datalist>`;
    return `<label class="manage-field">${esc(f.label)}${f.required?'<span class="required"> *</span>':''}${control}${hint}</label>`;
  }
  async function fieldHTML(fields,row) {
    const referenced=[...new Set(fields.map(f=>f.reference).filter(Boolean))];const sources=new Map(await Promise.all(referenced.map(async k=>[k,await api('options/'+k)])));
    for(const [k,v] of sources)referenceCache.set(k,v);
    return (await Promise.all(fields.map(async f=>{
      if(context.module==='lotteries'&&['startAt','endAt'].includes(f.key))return lotteryDateField(f.key,row[f.key],esc);
      if(f.key==='electronicPercent')return `<div data-product-payment-fields>${paymentFields(row,esc,'manage-field')}</div>`;
      if(['rebateBps','consumptionPercent','boostPercentXfq','boostPercentCny'].includes(f.key))return '';
      if(f.key==='carrier')return await courierField(f,row,esc);
      if(f.key==='mainImages')return productMainImagesField(row.mainImages,esc,'manage-field');
      if(f.key==='detailImages')return productImagesField(row.detailImages,esc,'manage-field');
      const raw=row[f.key]??f.default??(f.type==='select'?Object.keys(f.options)[0]:f.type==='number'?0:''),value=Array.isArray(raw)?raw.join(','):raw;
      const attrs=`name="${esc(f.key)}" ${f.required?'required':''} ${f.readOnly?'readonly':''} ${f.type==='datetime-local'?'step="1"':''}`;
      let control;
      if(f.reference) {let rows=sources.get(f.reference)||[];if(f.key==='order_id'&&context.module==='settlements')rows=rows.filter(r=>r.source!=='synthetic'&&!['unpaid','cancelled','refunded'].includes(r.state));if(context.module==='lotteryGroups')rows=rows.filter(r=>r.source!=='synthetic'&&(f.reference!=='products'||r.id==='group-toothbrush')&&(f.reference!=='platformLotteries'||r.state==='normal'&&r.automaticDraw&&r.automaticDraw!=='off'));control=`<select ${attrs}><option value="">请选择${esc(f.label)}</option>${rows.map(r=>`<option value="${esc(r.id)}" ${r.id===value?'selected':''}>${f.reference==='orders'?esc(r.id+' · '+r.memberName+' · ¥'+r.total):esc(r.name||r.shopname||(r.periods?'第'+r.periods+'期 / '+r.periods_this:r.memberName)||r.id)+' · '+esc(r.memberId||r.id)}${r.status==='hidden'?'（停用）':''}</option>`).join('')}</select>`;}
      else if(f.type==='select')control=`<select ${attrs}>${Object.entries(f.options).map(([k,v])=>`<option value="${esc(k)}" ${String(value)===k?'selected':''}>${esc(v)}</option>`).join('')}</select>`;
      else if(f.type==='textarea')control=`<textarea ${attrs} rows="3">${esc(value)}</textarea>`;
      else control=`<input ${attrs} type="${f.type==='image'?'text':f.type}" value="${esc(value)}" ${f.type==='number'?`min="${f.min??0}" max="${f.max??100000000}" step="${f.step??(f.integer?1:'0.01')}"`:''}>`;
      if(f.type==='image')control+=`<label class="upload-choice">上传本地图片<input type="file" accept="image/png,image/jpeg,image/webp" data-image-for="${esc(f.key)}"></label><small>也可填写现有 /assets/ 或 /uploads/ 图片路径。</small>`;
      if(context.module==='members'&&f.key==='inviterId'&&context.id) {
        control=control.replace('<select ','<select disabled data-referral-target ');
        return `<div class="manage-field wide"><label>${esc(f.label)}${control}</label><small>推荐关系不自动迁移；确需更正时填写原因并单独确认。历史安置关系已停用。</small><label><input type="checkbox" data-referral-special>更正推荐关系</label><div data-referral-application hidden><label>更正原因<textarea name="relationshipReason" disabled maxlength="1000" rows="3"></textarea></label><label><input type="checkbox" name="confirmRelationship" disabled>我确认已核实本次推荐关系更正</label></div></div>`;
      }
      if(f.key==='details')control=submittedDetails(value)+`<textarea name="details" readonly hidden>${esc(value)}</textarea>`;
      return `<label class="manage-field ${f.type==='textarea'?'wide':''}">${esc(f.label)}${f.required?'<span class="required"> *</span>':''}${control}${context.module==='lotteries'?lotteryLegacyHint(f.key,esc):''}</label>`;
    }))).join('');
  }
  async function open(module,id,action) {
    if(action==='adjust'&&config.allowAccountAdjustment!==true)throw Error('正式运行已关闭手工账户调整');
    if(action==='confirm-payment'&&config.allowLocalPaymentRecording!==true)throw Error('当前运行模式已关闭本地确认收款，请通过真实支付渠道收款');
    if(action==='trash'){document.dispatchEvent(new CustomEvent('platform-trash',{detail:{module}}));return;}
    const kind=schema.modules[module]?.kind||forms[module]?.kind||module;
    let row=id?cache.get(module+'/'+id):{};
    if(id&&action!=='restore')row=(await api('record/'+kind+'/'+encodeURIComponent(id))).row;
    if(action==='create'&&module==='lotteries')row={ruleModel:'consumer-promotion-v3',integraltype:'currency_cnyxfq',nums:10,days:1,automaticDraw:'full',winnerCount:1,pointsBasis:'total',referralMode:'off'};
    if(action==='create'&&module==='lotteryGroups')row={need_num:10};
    if(action==='create'&&module==='products')row={placement:'savings',category:'食品',shopId:'local-main',freightId:'default',rebateBps:1000};
    context={module,id,action,row,fields:[]};requestId=crypto.randomUUID();busy=false;
    let fields,heading,notice='',extra='';
    if(action==='edit'||action==='create'&&forms[module]) {fields=forms[module].fields;heading=(id?'编辑':'新增')+forms[module].title;if(module==='products')extra=`<h3>商品规格</h3><p class="muted">规格价格须不低于进货价的1.6倍，库存按规格合计。每档规格可单独配主图和详情图，小程序里选中该规格时顶部大图与「产品详情」一起切换；不配则沿用商品主图和商品详情图。</p><div id="manage-skus">${(row.skus||[]).map(skuRow).join('')}</div><button class="button" type="button" data-add-sku>＋ 添加规格</button>`;}
    else if(action==='adjust') {
      fields=[t('user_id','会员',{reference:'members',required:true}),select('currency','账户',config.accounts),select('direction','方向',{credit:'增加',debit:'扣减'}),n('amount','变更金额',{min:0.01}),reason];row={user_id:module==='members'?id:'',currency:schema.modules[module]?.currency||'currency_cny',direction:'credit'};heading='账户调整';notice='余额与流水同步保存，每次变更记录原因。不会发起外部资金交易。';
    } else if(action==='create'&&module==='orders') {
      fields=[select('purchaseArea','业绩订单用途',{'':'普通订单/未分类',savings:'消费专区',gifts:'特惠套餐'}),t('memberId','下单会员',{reference:'members',required:true}),t('productId','商品',{reference:'products',required:true}),select('skuId','规格（选择商品后加载）',{'':'默认规格'}),n('quantity','数量',{integer:true,min:1,max:999}),t('recipient','收货人',{required:true}),t('phone','收货电话',{required:true}),t('addressText','收货地址',{required:true}),t('note','订单备注',{type:'textarea'})];row={quantity:1};heading='创建本地订单';notice='根据当前商品价格生成订单并扣减库存；有规格的商品须选择有效规格。';
    } else if(module==='automation'&&action==='run') {
      fields=[select('scope','检查范围',{all:'开奖及周期券任务',draw:'仅开奖'}),reason];row={scope:'all'};heading='立即检查自动任务';notice='仅检查已开放的开奖与周期券任务；历史分红已停用。重复执行不会重复发放。';
    } else if(action==='settings') {
      fields=config.settings[module].fields;row=await api('settings/'+module);context.row=row;context.revision=(await api('settings-revision/'+module)).revision;heading=config.settings[module].title;
    } else if(action==='archive'||action==='restore') {
      fields=[];heading=(action==='restore'?'恢复':'移入回收站')+'资料';notice=`${row.name||row.shopname||id}。有关联引用时将阻止回收；可在编辑中停用。`;
    } else if(module==='refunds'&&action==='partial') {
      const order=await api('orders/'+encodeURIComponent(row.orderId));
      const used=order.refundedItems||{};
      const lines=(order.items||[]).map(i=>{const key=i.productId+'/'+(i.skuId||'');return {...i,key,left:Number(i.quantity||0)-Number(used[key]||0)};}).filter(l=>l.left>0);
      if(!lines.length)throw new Error('该订单商品已全部退款，没有可退件数');
      context.order=order;fields=[reason];heading='部分退款 · '+row.orderId;
      notice=`勾选要退的商品和件数，金额按商品单价自动计算；运费只在整单退时退回。订单总额 ¥${(order.totalCents/100).toFixed(2)}，已退 ¥${(Number(order.refundedCents||0)/100).toFixed(2)}。在线支付的订单确认后立即原路退回，不可撤销。`;
      extra=`<div class="table-wrap"><table><thead><tr><th>退</th><th>商品</th><th>单价</th><th>可退</th><th>件数</th></tr></thead><tbody>${lines.map(l=>`<tr data-pr-unit="${l.unitCents}" data-pr-left="${l.left}" data-pr-product="${esc(l.productId)}" data-pr-sku="${esc(l.skuId||'')}"><td><input type="checkbox" data-pr-pick checked aria-label="退这件商品"></td><td>${esc(l.name)}${l.skuName?' · '+esc(l.skuName):''}</td><td>¥ ${(l.unitCents/100).toFixed(2)}</td><td>${l.left}</td><td><input type="number" data-pr-qty min="1" max="${l.left}" value="1" style="width:72px"></td></tr>`).join('')}</tbody></table></div><p id="manage-partial-total" class="partial-total"></p>`;
    } else {
      fields=[reason];heading=action==='reverse'&&module==='draws'?'冲回开奖奖励':action==='reverse'&&module==='settlements'?'冲回结算':names[action]||action;
      if(['recharges','userWithdrawals','settlements','draws'].includes(module))notice=module==='draws'?'整团奖励同事务冲回，任一会员余额不足则全部回滚。保留原中奖结果，不会重新开奖。':'此操作仅处理本地账户和业务记录，不会调用外部支付或银行。';
      if(action==='mark-paid')fields.unshift(t('reference','已完成打款的结果凭据',{required:true}));
      if(action==='close'){fields.unshift(select('status','结束状态',{failed:'结束未成团',success:'已成团（须满员）'}));notice='结束团不会开奖，不会指定中奖会员或发放奖励。';}
      if(action==='ship'||action==='update-shipping')fields.unshift(t('carrier','快递公司',{required:true}),t('trackingNo','运单号',{required:true}));
      if(action==='update-address'){fields=[t('recipient','收货人',{required:true}),t('phone','收货电话',{required:true}),t('addressText','收货地址',{required:true})];row={...row,recipient:row.address?.name,phone:row.address?.phone,addressText:row.address?.address};}
      if(action==='update-note')fields=[t('note','订单备注',{type:'textarea'})];
      if(action==='refund')fields=[select('afterSaleType','售后类型',{refund:'退货退款',exchange:'中奖商品7天换货'}),reason];
    }
    context.fields=fields;el('manage-title').textContent=heading;el('manage-error').textContent='';
    el('manage-body').innerHTML=(notice?`<div class="notice amber">${esc(notice)}</div>`:'')+`<div class="manage-fields">${await fieldHTML(fields,row)}</div>`+extra;
    el('manage-save').disabled=false;el('manage-save').textContent=['archive','restore'].includes(action)?heading:'保存并执行';
    refreshProductImages(dialog);
    if(module==='lotteries'&&['create','edit'].includes(action))initializeLotteryForm(el('manage-form'),row);
    if(module==='refunds'&&action==='partial')refreshPartialTotal();
    if(!dialog.open)dialog.showModal();
  }
  document.addEventListener('click',e=>{
    const b=e.target.closest('button');if(!b)return;
    if(b.hasAttribute('data-manage-close')){if(!busy)dialog.close();return;}
    if(b.hasAttribute('data-add-sku'))el('manage-skus').insertAdjacentHTML('beforeend',skuRow());
    if(b.hasAttribute('data-remove-line'))b.closest('.sku-line').remove();
    if(b.dataset.manageShip){shipOrder(b.dataset.manageShip,b).catch(err=>toast(err.message));return;}
    if(b.dataset.manageModule)open(b.dataset.manageModule,b.dataset.manageId,b.dataset.manageAction).catch(e=>toast(e.message));
  });
  dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
  dialog.addEventListener('change',async e=>{
    if(context?.module==='lotteries'&&['ruleModel','state'].includes(e.target.name))refreshLotteryForm(el('manage-form'));
    if(e.target.name==='placement'&&context?.module==='products')refreshPaymentFields(el('manage-form'),context.row,esc,'manage-field');
    if(context?.module==='members'&&e.target.hasAttribute('data-referral-special')) {
      const enabled=e.target.checked,target=dialog.querySelector('[data-referral-target]');
      target.disabled=!enabled;dialog.querySelector('[data-referral-application]').hidden=!enabled;
      for(const control of dialog.querySelectorAll('[name="relationshipReason"],[name="confirmRelationship"]')) {control.disabled=!enabled;control.required=enabled;}
      if(!enabled){target.value=context.row.inviterId||'';dialog.querySelector('[name="confirmRelationship"]').checked=false;}
    }
    if(context?.module==='refunds'&&context.action==='partial'&&e.target.closest('[data-pr-unit]'))refreshPartialTotal();
    if(context?.module==='settlements'&&e.target.name==='order_id'){
      const o=(referenceCache.get('orders')||[]).find(o=>o.id===e.target.value),control=dialog.querySelector('[name="goods_id"]');
      control.innerHTML='<option value="">请选择订单商品</option>'+(o?.items||[]).map(i=>`<option value="${esc(i.productId)}">${esc(i.name)} · ${esc(i.productId)}</option>`).join('');
    }
    if(context?.module==='orders'&&context.action==='create'&&e.target.name==='productId'){
      const p=(referenceCache.get('products')||[]).find(p=>p.id===e.target.value),control=dialog.querySelector('[name="skuId"]');
      control.innerHTML=p?.skus?.length?'<option value="">请选择规格</option>'+p.skus.map(s=>`<option value="${esc(s.id)}">${esc(s.name)} · ¥${esc(s.price)} · 库存${s.stock}</option>`).join(''):'<option value="">默认规格</option>';control.required=Boolean(p?.skus?.length);
    }
    if(!e.target.dataset.imageFor||!e.target.files[0])return;
    try {const file=e.target.files[0];if(file.size>8*1024*1024)throw new Error('图片需小于8MB');const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(file);});const result=await api('upload','POST',{base64:data},'admin');dialog.querySelector(`[name="${e.target.dataset.imageFor}"]`).value=result.url;toast('图片已上传');}catch(err){el('manage-error').textContent=err.message;}
  });
  el('manage-form').addEventListener('submit',async e=>{
    e.preventDefault();if(busy)return;busy=true;el('manage-save').disabled=true;el('manage-error').textContent='';
    try {
      const {module,id,action,row}=context;
      let input=Object.fromEntries(new FormData(e.target));
      if(module==='lotteries'&&['create','edit'].includes(action))input=collectLotteryInput(e.target,input);
      if(module==='members')input.confirmRelationship=input.confirmRelationship==='on';
      for(const f of context.fields)if(f.type==='number')input[f.key]=input[f.key]===''?'':Number(input[f.key]);
      input.version=row.version;input.updatedAt=row.updatedAt;input.requestId=requestId;
      let path,method='POST';
      if(action==='adjust')path='adjust';
      else if(module==='automation'&&action==='run')path='automation/run';
      else if(module==='draws')path='automation/draws/'+encodeURIComponent(id)+'/'+action;
      else if(action==='settings'){path='settings/'+module;method='PUT';input.revision=context.revision;}
      else if(module==='orders') {
        path='orders'+(id?'/'+encodeURIComponent(id)+'/'+action:'');
        if(!id)Object.assign(input,{items:[{productId:input.productId,skuId:input.skuId,quantity:input.quantity}],address:{name:input.recipient,phone:input.phone,address:input.addressText}});
        if(action==='update-address')input.address={name:input.recipient,phone:input.phone,address:input.addressText};
      } else if(module==='refunds'){
        path='refunds/'+encodeURIComponent(id)+'/'+(action==='partial'?'approve':action);
        if(action==='partial'){
          const picked=partialSelection();
          if(!picked.items.length)throw new Error('请选择要退款的商品和件数');
          if(!confirm(`确认退款 ¥ ${(picked.cents/100).toFixed(2)}？在线支付的订单会立即原路退回买家，操作不可撤销。`))return;
          input.items=picked.items;
        }
      }
      else {path='entities/'+module+(id?'/'+encodeURIComponent(id):'');if(action==='edit')method='PUT';if(action==='archive')method='DELETE';if(action==='restore'||!['edit','create','archive'].includes(action))path+='/'+action;}
      // 让利比例在表单里以百分比填写（paymentFields），提交前换算成基点
      if(module==='products'&&input.rebatePercent!==undefined&&input.rebatePercent!==''){input.rebateBps=Math.round(Number(input.rebatePercent)*100);delete input.rebatePercent;}
      if(module==='products'&&['create','edit'].includes(action)){input.skus=[...dialog.querySelectorAll('.sku-line')].map(line=>{const sku={id:line.dataset.skuId,sn:row.skus?.find(s=>s.id===line.dataset.skuId)?.sn||'',...Object.fromEntries([...line.querySelectorAll('[data-sku]')].map(i=>[i.dataset.sku,i.value]))};
        // 规格主图/详情图在表单里是 JSON 字符串（隐藏域），提交前还原成数组
        if(typeof sku.mainImages==='string'){try{sku.mainImages=JSON.parse(sku.mainImages||'[]');}catch{sku.mainImages=[];}}
        if(typeof sku.detailImages==='string'){try{sku.detailImages=JSON.parse(sku.detailImages||'[]');}catch{sku.detailImages=[];}}
        return sku;});input.detailImages=readProductImages(e.target);input.mainImages=readProductMainImages(e.target);}
      const result=await api(path,method,input);dialog.close();toast(path==='automation/run'?`检查完成：开奖${result.draws}团，待重试${result.errors.length}项`:'操作已保存');await refresh();
    }catch(err){el('manage-error').textContent=err.message;}finally{busy=false;el('manage-save').disabled=false;}
  });
  /**
   * 发货：一个动作走完「出单 + 改状态」。
   *   ① 已有运单号（一键取号得到、手工填过、或风火递回调已写回）→ 直接转「待收货」；
   *   ② 没有运单号 → 推给风火递「自动打印」取号出纸，回调把单号写回后自动转「待收货」。
   * 点完不会立刻有单号，所以这里轮询到单号出现为止。
   */
  async function shipOrder(id,button){
    const order=await api('orders/'+encodeURIComponent(id));
    if(!order)throw new Error('订单不存在');
    if(['receiving','commenting','completed'].includes(order.state))throw new Error('这单已经发货了，单号 '+(order.trackingNo||'—'));
    if(order.state!=='shipping')throw new Error('只有「待发货」的订单需要发货');
    if(order.fulfillment==='pickup')throw new Error('自提订单不用发货，让会员凭核销码提货');
    if(order.supplier===true||order.supplierOrder)throw new Error('供应链代发订单由供应链平台直发，这边不用发货；10 分钟后会自动出备货单留档');
    const label=button?button.textContent:'';if(button){button.disabled=true;button.textContent='发货中…';}
    try{
      const knownTracking=order.express?.waybillId||order.trackingNo||'';
      if(knownTracking){
        await api('orders/'+encodeURIComponent(id)+'/ship','POST',{carrier:order.express?.deliveryName||order.carrier||'快递',trackingNo:knownTracking});
        toast('已发货：'+knownTracking+'，订单转「待收货」');
        return;
      }
      const pushed=Boolean(order.fhd?.pushedAt);
      // 风火递对 tradeId 永久去重：同号重推只更新旧单，不会重新进待打印列表，必须换号
      if(pushed&&!confirm('这单已经推送过但还没收到面单号。\n换号重推（-R1）可以让风火递重新取号打印，继续吗？'))return;
      const result=await api('orders/'+encodeURIComponent(id)+'/fhd','POST',pushed?{reissue:true}:{});
      toast(result.skipped?'这单已经在风火递待打印列表里了':'已推送打单，等快递面单出纸…');
      const done=await waitWaybill(id);
      toast(done?'已发货：'+done.trackingNo+(done.carrier?'（'+done.carrier+'）':'')+'，订单转「待收货」'
        :'已推送，但两分钟内没收到单号。请检查风火递「自动打印」是否开启、打单页是否还开着');
    } finally { if(button){button.disabled=false;button.textContent=label;} await refresh(); }
  }
  async function waitWaybill(id,{tries=30,gap=4000}={}){
    for(let i=0;i<tries;i++){
      await new Promise(r=>setTimeout(r,gap));
      try{const order=await api('orders/'+encodeURIComponent(id));if(order?.trackingNo)return order;}catch{/* 抖动继续等 */}
    }
    return null;
  }
  return {toolbar,buttons,open};
}
