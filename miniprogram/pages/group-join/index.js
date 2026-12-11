const api = require('../../utils/api');
const d = require('../../utils/design');
const manifest = require('../../data/design-manifest');
const { accountText } = require('../../utils/amount');
const states = { running: '等待成团开奖', drawn: '已开奖', failed: '到期未成团', reversed: '奖励已冲回' };
Page({
  data: { title:'我要参团', statusBarHeight:24, navigationHeight:44, price:'', category:'', categoryOpen:false, paymentConfirm:null, canOpenGroup:false, categories:['牙刷'], tiers:['','99','199','399','899','1599','3999','9999'].map(id=>({id,name:id||'全部'})), groups:[], total:0, page:1, loading:false, error:'', session:null, dailySession:null, sessionTitle:'暂无活动', clock:['00','00','00'], clockNote:'距离本场结束' },
  onLoad(options) { d.init(this,'我要参团'); this.setData({navigationHeight:Math.max(this.data.navigationHeight,wx.getWindowInfo().windowWidth*49/456)}); this.showResultsOnLoad=options.results==='1'; this.sequence=0; this.qualificationSequence=0; },
  onShow() { this.hidden=false; return Promise.all([this.loadRemote(),this.loadQualification()]).then(() => { if(this.hidden)return; this.startClock(); if(this.showResultsOnLoad){this.showResultsOnLoad=false;this.showResults();} if(this.addressGroupId){const id=this.addressGroupId;this.addressGroupId=null;return this.onGroup({currentTarget:{dataset:{id}}},false);} }); },
  onHide() { this.hidden=true; clearInterval(this.clockTimer); clearInterval(this.refreshTimer); this.sequence++; this.qualificationSequence++; this.setData({canOpenGroup:false}); },
  onUnload() { this.pendingPayment=null; this.addressGroupId=null; this.onHide(); },
  onBack:d.back,
  loadQualification() {
    const seq=++this.qualificationSequence;
    this.setData({canOpenGroup:false});
    return api.request('member/group-qualification','GET',undefined,true).then(q=>{
      if(seq===this.qualificationSequence&&!this.hidden)this.setData({canOpenGroup:Boolean(q&&Array.isArray(q.prices)&&q.prices.length)});
    }).catch(()=>{if(seq===this.qualificationSequence&&!this.hidden)this.setData({canOpenGroup:false});});
  },
  onOpenGroup() {
    if(this.submitting)return;
    return api.request('member/group-open-options','GET',undefined,true).then(result=>{
      if(result.openingQuota?.mode==='limited'&&result.openingQuota.remaining===0){d.notice('今日开团次数已用完','今日已开'+result.openingQuota.used+'次，每天最多'+result.openingQuota.dailyLimit+'次，请明日再开团。');return;}
      if(result.availabilityMessage){d.notice('活动时间',result.availabilityMessage);return;}
      if(!result.options.length){d.notice('开团资格','当前直推业绩 '+accountText(result.qualification.performance)+'，暂无符合档位的开放商品。');return;}
      const quota=result.openingQuota,quotaText=quota?'\n今日已开'+quota.used+'次；'+(quota.mode==='limited'?'每天最多'+quota.dailyLimit+'次，剩余'+quota.remaining+'次。':'当前不限开团次数。'):'';
      // 付款口径由后端按活动规则给：现金团 40% 抵扣券 + 60% 线上支付，历史消费券团仍是 60% 消费券。
      const payText=o=>o.cash?'\n10单满团开奖，会员使用40%抵扣券和60%随行付现金付款。':'\n10单满团开奖，会员使用40%抵扣券和60%消费券付款。';
      this.choose(result.options,o=>o.name+' · '+Number(o.price).toFixed(2),o=>wx.showModal({title:'确认开团',content:o.name+' · '+Number(o.price).toFixed(2)+payText(o)+quotaText,success:r=>{if(!r.confirm||this.submitting)return;this.submitting=true;this.openRequest=this.openRequest||'open-'+Date.now()+'-'+Math.random().toString(36).slice(2,10);api.request('member/groups','POST',{...o,requestId:this.openRequest},true).then(()=>{this.openRequest=null;d.notice('开团成功','团已创建，可在列表中参团并分享给好友。');return this.loadRemote();}).catch(e=>d.notice('开团未完成',e.message)).finally(()=>{this.submitting=false;});}}));
    }).catch(e=>d.notice('读取失败',e.message));
  },
  onVoucherRecords() {
    return api.request('member/group-vouchers','GET',undefined,true).then(rows=>{if(!rows.length){d.notice('我的消费券发放','暂无消费积分兑券记录。达标轮次按23:59未兑消费积分占比，于次日00:59发放。');return;}this.choose(rows,r=>'第'+r.sequence+'轮 · '+(Number(r.units)/10000).toFixed(2),r=>d.notice('第'+r.sequence+'轮消费券','个人快照消费积分 '+(r.quotaUnits/10000).toFixed(2)+'\n本次消费券 '+(r.units/10000).toFixed(2)+'\n'+(r.status==='completed'?'已到账，已扣等量消费积分':'待发放，消费积分已预留')+'\n'+(r.issuedAt?'实际到账 '+new Date(r.issuedAt).toLocaleString():'预计次日00:59到账')));}).catch(e=>d.notice('读取失败',e.message));
  },
  onIgnore(){},
  startClock() { clearInterval(this.clockTimer); clearInterval(this.refreshTimer); this.clockTimer=setInterval(()=>this.updateClock(),1000); this.refreshTimer=setInterval(()=>{if(!this.hidden&&!this.data.error&&!this.data.loading&&!this.submitting&&!this.data.categoryOpen&&!this.data.paymentConfirm&&this.data.page===1)this.loadRemote();},10000); },
  updateClock() {
    const s=this.data.session, timing=s||this.data.dailySession;
    const now=Date.now()+(this.clockOffset||0), target=timing&&Date.parse(timing.endsAt);
    const seconds=Number.isFinite(target)?Math.max(0,Math.floor((target-now)/1000)):0;
    const pad=n=>String(n).padStart(2,'0');
    const running=s&&now>=Date.parse(s.startsAt)&&now<Date.parse(s.endsAt);
    const groups=this.data.groups.filter(g=>!Number.isFinite(Date.parse(g.expiresAt))||Date.parse(g.expiresAt)>now);
    this.setData({sessionTitle:running?'活动正在开展':'暂无活动', clock:[pad(Math.floor(seconds/3600)),pad(Math.floor(seconds/60)%60),pad(seconds%60)],groups,total:Math.max(0,this.data.total-(this.data.groups.length-groups.length))});
    if(this.pendingPayment&&Date.parse(this.pendingPayment.group.expiresAt)<=now)this.onCancelPayment();
  },
  loadRemote(append=false) {
    const seq=++this.sequence, page=append?this.data.page+1:1;
    this.setData({loading:true,error:''});
    return api.request('member/group-catalog?'+api.query({price:this.data.price,category:this.data.category,page}),'GET',undefined,true).then(r=>{
      if(seq!==this.sequence||this.hidden)return;
      if(!r)throw Error('请连接服务后重试');
      this.clockOffset=Date.parse(r.serverTime)-Date.now();
      const rows=r.rows.filter(g=>(manifest.groupIds.includes(g.goods_id)||g.policy&&['consumer-promotion-v3','consumer-promotion-cash-v4'].includes(g.policy.model))).map(g=>({...g,manualTest:/十会员手动测试/.test(g.name||''),participantCount:Number.isInteger(g.participantCount)?g.participantCount:Number(g.join_num)||0,unitLabel:g.policy&&['consumer-promotion-v2','consumer-promotion-v3','consumer-promotion-cash-v4'].includes(g.policy.model)?'单':'人',image:api.image(g.image),price:Number(g.price).toFixed(2),retailPrice:Number(g.retailPrice).toFixed(2)}));
      const groups=append?this.data.groups.concat(rows.filter(g=>!this.data.groups.some(old=>old.id===g.id))):rows;
      this.setData({groups,total:r.total,page,session:r.session,dailySession:r.dailySession||null,categories:r.categories.length?r.categories:['牙刷']}); this.updateClock();
    }).catch(e=>{if(seq===this.sequence&&!this.hidden)this.setData({groups:append?this.data.groups:[],error:e.message});}).finally(()=>{if(seq===this.sequence&&!this.hidden)this.setData({loading:false});});
  },
  onPrice(e){this.setData({price:e.currentTarget.dataset.id});return this.loadRemote();},
  onCategory(){this.setData({categoryOpen:true});},
  onCloseCategory(){this.setData({categoryOpen:false});},
  onSelectCategory(e){this.setData({category:e.currentTarget.dataset.id,categoryOpen:false});return this.loadRemote();},
  onRetry(){return this.loadRemote();},
  onPullDownRefresh(){return this.loadRemote().finally(()=>wx.stopPullDownRefresh());},
  onReachBottom(){return this.onMore();},
  onMore(){if(!this.data.loading&&this.data.groups.length<this.data.total)return this.loadRemote(true);},
  result(group) {
    if(group.policy&&['consumer-promotion-v2','consumer-promotion-v3','consumer-promotion-cash-v4'].includes(group.policy.model)){
      const cash=group.policy.model==='consumer-promotion-cash-v4',latest=cash||group.policy.model==='consumer-promotion-v3',r=group.promotionResult,units=x=>latest?(x/10000).toFixed(2):accountText(x/10000),sum=currency=>(r.principal||[]).concat(r.credits||[]).filter(x=>x.currency===currency).reduce((n,x)=>n+x.units,0);
      const title=group.status==='reversed'?'奖励已冲回':group.status==='failed'?'未成团，已退回本金':!r?'等待成团开奖':r.goods?'已中奖':'未中奖';
      // 现金版：券回账户、现金原路退回随行付（渔家乐现金只走随行付，不接微信现金），
      // 另外单独发一笔「本单金额 1% 的消费券」，不能再写成「各支付账户 1%」。
      // 退款进度取后端 promotionResult.cashRefundStatus，别把「已发起」写成「已到账」：
      // approved 才是真到账，refunding 是活动结束已发起、渠道在途，pending 是还没开奖。
      const cashCents=((Number(r.cashRefundCents||0))/100).toFixed(2);
      const cashLine=r.cashRefundStatus==='approved'?'现金 ¥'+cashCents+' 已原路退回随行付原账户'
        :r.cashRefundStatus==='refunding'?'现金 ¥'+cashCents+' 正在原路退回随行付原账户（本单活动结束已发起，1-3 个工作日到账）'
        :'现金原路退回 ¥'+cashCents+'（本单活动结束即退回随行付原账户，1-3 个工作日到账）';
      const back=cash?('抵扣券退回 '+units(sum('currency_cny'))+' 券\n'+cashLine):('抵扣券退回 '+units(sum('currency_cny'))+'\n消费券退回 '+units(sum('currency_xfq')));
      const loserTail=group.status==='failed'?'到期不足10单，仅退回本金，不发奖励。':cash?('另发本单金额1%消费券 '+units((r.credits||[]).filter(x=>x.currency==='currency_xfq').reduce((n,x)=>n+x.units,0))+'，已到消费券账户。'):'其中包含原支付金额及各1%奖励。';
      const content=group.status==='reversed'?'奖励已冲回；原账户本金退款单独保留。':!r?'已付款参团，等待10单成团开奖。':r.goods?'获得本团商品，消费积分 '+units(r.points.units)+(latest?' 已到账，将按平台未兑积分比例兑换消费券。':' 已到账。分期兑换抵扣券待配置。'):'不获得商品。\n'+back+'\n'+loserTail;
      d.notice(group.productName+' · '+title,content+'\n关联订单：'+group.entry.order_no);return;
    }
    const label=group.drawStatus==='completed'?(group.entry.win==='yes'?'已中奖':'未中奖'):states[group.status]||'等待开奖';
    d.notice(group.productName+' · '+label,group.join_num+'/'+group.need_num+' 人\n'+(group.drawStatus==='completed'?'奖励：'+group.reward+' '+group.rewardAccount:group.status==='reversed'?'原开奖结果保留，奖励已冲回。':group.status==='failed'?'本团到期人数不足，未发放奖励。':'已参团，请等待开奖结果。')+'\n关联订单：'+group.entry.order_no);
  },
  showResults() {
    return api.request('member/group-results','GET',undefined,true).then(rows=>{const results=rows.flatMap(g=>g.ownEntries&&g.ownEntries.length?g.ownEntries.map(e=>({...g,entry:e,promotionResult:e.promotionResult})):g);if(!results.length){d.notice('我的参团','暂无参团记录');return;}this.choose(results,r=>r.productName+' · '+r.entry.order_no,r=>this.result(r));}).catch(e=>d.notice('读取失败',e.message));
  },
  choose(rows,label,select,offset=0) {
    const part=rows.slice(offset,offset+5),more=rows.length>offset+5;
    wx.showActionSheet({itemList:part.map(label).concat(more?['更多记录']:[]),success:r=>{if(r.tapIndex===part.length&&more)this.choose(rows,label,select,offset+5);else if(part[r.tapIndex])select(part[r.tapIndex]);}});
  },
  onGroup(e,allowAddressEntry=true) {
    if(this.submitting||this.checkingPayment||this.preparingOrder||this.data.paymentConfirm)return;
    const id=e.currentTarget.dataset.id;
    this.preparingOrder=true;
    return api.request('member/groups/'+encodeURIComponent(id),'GET',undefined,true).then(g=>{
      if(g.joined){d.notice('参团提示','您已参加此团，不能重复参加');return;}
      if(g.policy&&['consumer-promotion-v2','consumer-promotion-v3','consumer-promotion-cash-v4'].includes(g.policy.model)){
        if(!g.canJoin){d.notice('暂不可参团','活动尚未开始、名额已满或已结束，请刷新查看。');return;}
        if(g.eligibleOrders.length){this.choose(g.eligibleOrders,o=>'已支付 · '+o.id,o=>wx.showModal({title:'确认参团',content:'本订单已完成40%抵扣券＋60%'+(g.policy.model==='consumer-promotion-cash-v4'?'现金':g.policy.model==='consumer-promotion-v3'?'消费券':'余额')+'付款。10单成团，1单得商品；9单退回本金（现金本单活动结束即退回随行付原账户）并各发本单金额1%消费券。',confirmText:'确认参团',success:r=>{if(r.confirm)this.join(id,o.id);}}));return;}
        if(g.unpaidOrders.length){this.choose(g.unpaidOrders,o=>'待付款 · '+o.id,o=>this.confirmPayment(g,o));return;}
        return this.newPromotionOrder(g,allowAddressEntry);
      }
      if(!g.canJoin){d.notice('暂不可参团','场次尚未开始、人数已满或已结束，请刷新查看。');return;}
      if(!g.eligibleOrders.length){d.notice('暂无可用订单','请先完成该商品订单付款，再使用本人未退款、未参团的订单参加。');return;}
      this.choose(g.eligibleOrders,o=>o.id+' · ¥'+Number(o.total).toFixed(2),order=>{
        const p=g.policy,content=g.need_num+'人成团，'+p.winnerCount+'人中奖。\n中奖奖励 '+(p.winnerCents/100).toFixed(2)+' 券，未中奖奖励 '+(p.loserCents/100).toFixed(2)+' 券（'+g.rewardAccount+'）。\n到期人数不足不开奖。\n订单：'+order.id+(g.note?'\n'+g.note:'');
        wx.showModal({title:'确认参加'+g.productName+'拼团',content,confirmText:'确认参团',success:r=>{if(r.confirm)this.join(id,order.id);}});
      });
    }).catch(e=>d.notice('读取失败',e.message)).finally(()=>{this.preparingOrder=false;});
  },
  confirmPayment(group, order, address, skuId, fulfillment) {
    if(this.submitting||this.pendingPayment)return;
    const price=Number(group.price),way=fulfillment||order&&order.fulfillment||'delivery';
    // 金额一律用后端算好的拆分：券 40% / 现金 60% 的碎分归属（余数归券）只有服务端一处口径，
    // 前端自己乘 0.4/0.6 会出现「界面 59.40、实际收 59.41」的差额。
    const pay=group.payment||{},cash=Boolean(pay.cashPayment);
    this.pendingPayment={group,order,address,skuId,fulfillment:way,cash};
    this.setData({paymentConfirm:{total:price.toFixed(2),electronic:pay.electronic||(price*0.4).toFixed(2),secondLabel:cash?'随行付现金':(group.policy&&group.policy.model==='consumer-promotion-v3'?'消费券抵扣':'余额抵扣'),secondAmount:cash?(pay.cash||(price*0.6).toFixed(2)):(pay.consumption||(price*0.6).toFixed(2)),secondUnit:cash?' 元':' 券',cash,tip:cash?'确认后调起随行付收银台；抵扣券在款项到账后扣除，未中奖时本单活动结束即把现金原路退回随行付原账户。':'',fulfillmentLabel:way==='pickup'?'到店自提 · 中奖后凭核销码提货':'送货上门'}});
  },
  onCancelPayment() { if(this.submitting)return; this.pendingPayment=null; this.setData({paymentConfirm:null}); },
  onConfirmPayment() {
    if(this.submitting||this.checkingPayment||!this.pendingPayment)return;
    const {group,order,address,skuId,fulfillment,cash}=this.pendingPayment;
    this.pendingPayment=null; this.checkingPayment=true; this.setData({paymentConfirm:null});
    return api.request('member/groups/'+encodeURIComponent(group.id),'GET',undefined,true).then(current=>{
      if(current.joined){d.notice('参团提示','您已参加此团，不能重复参加');return;}
      if(!current.canJoin){d.notice('暂不可参团','活动尚未开始、名额已满或已结束，请刷新查看。');return;}
      return this.payAndJoin(group,order,address,skuId,fulfillment,cash);
    }).catch(error=>d.notice('参团未完成',error.message)).finally(()=>{this.checkingPayment=false;});
  },
  /** 调起随行付收银台并等回调落账（随行付返回的正是 wx.requestPayment 所需参数） */
  requestPayment(params) {
    if(!params||!params.package)throw Error('下单结果不完整，请重试');
    return new Promise((resolve,reject)=>{
      wx.requestPayment({timeStamp:String(params.timeStamp),nonceStr:params.nonceStr,package:params.package,signType:params.signType||'RSA',paySign:params.paySign,success:resolve,fail:error=>reject(Object.assign(Error('支付未完成'),{errMsg:error.errMsg||''}))});
    });
  },
  // 先定规格与履约方式，再去要地址：选自提的顾客不该被地址簿卡住。
  newPromotionOrder(group,allowAddressEntry=true) {
    return Promise.all([api.request('shop/products/'+encodeURIComponent(group.goods_id)),api.request('member/profile','GET',undefined,true).catch(()=>null)]).then(([product,profile])=>{
      const member=profile&&profile.profile||{},pick=skuId=>{
        wx.showActionSheet({itemList:['到店自提（中奖后凭核销码到总仓或任意门店提货）','送货上门（需填写收货地址）'],success:r=>{
          if(r.tapIndex===0){this.confirmPayment(group,null,{name:member.name||'会员',phone:member.phone||'',address:'总仓或任意门店自提'},skuId,'pickup');return;}
          if(r.tapIndex===1)return this.deliveryAddress(group,skuId,allowAddressEntry);
        }});
      };
      if(product.skus&&product.skus.length){const skus=product.skus.filter(s=>s.stock>0);if(!skus.length){d.notice('暂不可参团','商品规格暂无库存。');return;}if(skus.length===1)pick(skus[0].id);else this.choose(skus,s=>s.name,s=>pick(s.id));}else pick('');
    });
  },
  deliveryAddress(group,skuId,allowAddressEntry) {
    return api.request('member/addresses','GET',undefined,true).then(addresses=>{
      if(!addresses.length){if(allowAddressEntry){this.addressGroupId=group.id;wx.navigateTo({url:'/pages/addresses/index?add=1&from=group',fail:error=>{this.addressGroupId=null;d.notice('地址页面未打开',error.errMsg||'请稍后重试');}});}return;}
      const address=addresses.find(a=>a.isDefault)||addresses[0];
      this.confirmPayment(group,null,address,skuId,'delivery');
    });
  },
  payAndJoin(group, order, address, skuId, fulfillment='delivery', cashPayment=false) {
    if(this.submitting)return;this.submitting=true;
    this.paymentRequests=this.paymentRequests||{};
    const requestId=this.paymentRequests[group.id]||(this.paymentRequests[group.id]='group-'+Date.now()+'-'+Math.random().toString(36).slice(2,10));
    let paidOrderId;
    const base='member/groups/'+encodeURIComponent(group.id);
    const created=order?Promise.resolve(order):api.request('member/orders','POST',{promotionGroupId:group.id,requestId,items:[{productId:group.goods_id,quantity:1,skuId:skuId||''}],fulfillment,address:{name:address.name,phone:address.phone,address:address.address}},true);
    // 抵扣券＋现金：先预下单（服务端同时冻结抵扣券），调起随行付收银台，
    // 等回调把订单推进到 group_pending 后再参团——没收到钱就参团等于白送商品。
    const payCash=o=>api.request('member/pay/prepay','POST',{orderId:o.id,paymentMethod:'electronic-cash'},true)
      .then(params=>this.requestPayment(params))
      .then(()=>new Promise(resolve=>setTimeout(resolve,1200)));
    return created.then(o=>{paidOrderId=o.id;return cashPayment?payCash(o).then(()=>api.request(base+'/join','POST',{orderId:o.id},true)):api.request(base+'/pay','POST',{orderId:o.id},true).then(()=>api.request(base+'/join','POST',{orderId:o.id},true));}).then(()=>{delete this.paymentRequests[group.id];const g=api.request(base,'GET',undefined,true);return g;}).then(g=>{this.orderResult(g,paidOrderId);return this.loadRemote();}).catch(e=>{const raw=String(e.errMsg||'').replace(/^requestPayment:fail\s*/i,'').trim();d.notice('支付或参团未完成',e.message+(raw?'：'+raw.slice(0,60):'')+'\n已付款订单可重新选择参团，不会重复扣款。');return this.loadRemote();}).finally(()=>{this.submitting=false;});
  },
  orderResult(group,orderId){const e=group.ownEntries&&group.ownEntries.find(x=>x.order_no===orderId);this.result(e?{...group,entry:e,promotionResult:e.promotionResult}:group);},
  join(id,orderId) {
    if(this.submitting)return;this.submitting=true;
    return api.request('member/groups/'+encodeURIComponent(id)+'/join','POST',{orderId},true).then(()=>api.request('member/groups/'+encodeURIComponent(id),'GET',undefined,true)).then(g=>{this.orderResult(g,orderId);return this.loadRemote();}).catch(e=>{d.notice('参团未完成',e.message);return this.loadRemote();}).finally(()=>{this.submitting=false;});
  }
});
