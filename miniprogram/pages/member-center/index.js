const m=require('../../utils/member'),d=require('../../utils/design'),manifest=require('../../data/design-manifest'),customer=require('../../utils/customer-center'),privacy=require('../../utils/privacy');
const titles={profile:'账户设置',settings:'设置',friends:'客户中心',performance:'业绩统计',metric:'统计明细',support:'客服中心',security:'账户与安全',notifications:'新消息通知',general:'通用',about:'关于'};
// 版本号取当前运行版本（体验版/正式版由微信注入），取不到时回落到发布版本号。
const FALLBACK_VERSION='版本 1.4.2';
function appVersion(){try{const v=wx.getAccountInfoSync&&wx.getAccountInfoSync().miniProgram.version;return v?('版本 '+v):FALLBACK_VERSION;}catch(e){return FALLBACK_VERSION;}}
Page({
data:{"title":"设置","version":"版本 1.0.15","statusBarHeight":24,"navigationHeight":44,"view":"settings","center":null,"shop":null,"name":"","phone":"","bio":"","gender":"保密","birthday":"","avatarPath":"/assets/account-avatar.png","loading":false,"saving":false,"error":"","phoneEditing":false,"phoneDraft":"","phoneCode":"","phoneError":"","phoneSending":false,"phoneMode":"","phoneMasked":"","friendTab":"friends","keyword":"","friendRows":[],"customerCount":0,"customerMetrics":[],"metricType":"friends","metricTitle":"","metricSubtitle":"","metricRows":[],"metricCount":0,"spendingRows":[],"spendingTotals":{},"spendingAvailable":false,"spendingEmpty":true,"inviterLabel":"暂无推荐官","statisticsProgress":0,"preferences":{"banner":true,"sound":true,"vibration":true,"screenshot":false,"rotation":false,"location":false},"preferenceVersion":0,"settingsRows":[{"name":"我的权益包","url":"/pages/package-entitlements/index"},{"name":"账户设置","url":"/pages/member-center/index?view=profile"},{"name":"收货地址","url":"/pages/addresses/index"},{"name":"账户与安全","url":"/pages/member-center/index?view=security"},{"name":"新消息通知","url":"/pages/member-center/index?view=notifications"},{"name":"通用","url":"/pages/member-center/index?view=general"},{"name":"关于","url":"/pages/member-center/index?view=about"}]},
onLoad(o){const view=manifest.memberViews.includes(o.view)?o.view:'settings',metricType=['friends','customers','spending'].includes(o.type)?o.type:'friends';this.setData({view,metricType,viewportHeight:wx.getWindowInfo().windowHeight,performanceMode:'net',version:appVersion(),...customer.performanceData({},'net'),...customer.metricDetailData({},metricType)});d.init(this,titles[view]);if(['friends','performance'].includes(view))wx.setNavigationBarColor({frontColor:'#000000',backgroundColor:'#279616'});},
onBack:d.back,
onLink:d.link,
onField:m.field,
load(){m.load(this,'member/center',true,center=>{this.setData({center,name:center.profile.name,phone:center.profile.phone||'',bio:center.profile.bio||'',gender:center.profile.gender||'保密',birthday:center.profile.birthday||''});this.setData({...customer.viewData(center),...customer.performanceData(center,this.data.performanceMode),...customer.metricDetailData(center,this.data.metricType)});this.filterFriends();if(center.profile.avatar)d.media(center.profile.avatar).then(avatarPath=>this.setData({avatarPath})).catch(()=>{});});m.load(this,'shop/profile',false,shop=>this.setData({shop}));if(['general','notifications'].includes(this.data.view))m.load(this,'member/drafts/preferences',true,r=>this.setData({preferences:{...this.data.preferences,...r.fields},preferenceVersion:r.version}));},
onShow(){this.load();},
onRetry(){this.load();},
onBirthday(e){this.setData({birthday:e.detail.value});},
onGender(){wx.showActionSheet({itemList:['男','女','保密'],success:r=>this.setData({gender:['男','女','保密'][r.tapIndex]})});},
onSave(){m.save(this,'member/profile','PUT',{version:this.data.center.profile.version,name:this.data.name,phone:this.data.phone,bio:this.data.bio,gender:this.data.gender,birthday:this.data.birthday},()=>{wx.showToast({title:'资料已保存',icon:'none'});this.load();});},
onIgnore(){},
onSupport(){if(this.data.shop&&this.data.shop.servicePhone)wx.makePhoneCall({phoneNumber:this.data.shop.servicePhone});else d.notice('客服中心','客服电话尚未配置，可提交反馈并查看站内回复。');},
onOnline(){wx.navigateTo({url:'/pages/requests/index?type=feedback'});},
onSearch(e){this.setData({keyword:e.detail.value});this.filterFriends();},
onSearchConfirm(){this.filterFriends();},
onStatsScroll(e){const width=wx.getWindowInfo().windowWidth*650/750;const max=Math.max(0,e.detail.scrollWidth-width);const progress=max?Math.min(1,Math.max(0,e.detail.scrollLeft/max)):0;if(Math.abs(progress-this.data.statisticsProgress)>.01)this.setData({statisticsProgress:progress});},
onMetric(e){const id=e.currentTarget.dataset.id;if(id==='performance'){wx.navigateTo({url:'/pages/member-center/index?view=performance'});return;}if(!['friends','customers','spending'].includes(id))return;wx.navigateTo({url:'/pages/member-center/index?view=metric&type='+id});},
onPerformanceMode(e){if(this.data.center)this.setData(customer.performanceData(this.data.center,e.currentTarget.dataset.id));},
onFriendTab(e){this.setData({friendTab:e.currentTarget.dataset.id});this.filterFriends();},
filterFriends(){const c=this.data.center;if(!c)return;this.setData({friendRows:customer.filterRows(c,this.data.friendTab,this.data.keyword)});},
onPreference(e){const key=e.currentTarget.dataset.id,preferences={...this.data.preferences,[key]:e.detail.value};this.setData({preferences});m.save(this,'member/drafts/preferences','PUT',{version:this.data.preferenceVersion,fields:preferences},r=>this.setData({preferenceVersion:r.version}));},
onCache(){wx.showModal({title:'清除缓存',content:'清除界面缓存？后台订单、地址和账户资料保留。',success:r=>{if(r.confirm){wx.clearStorageSync();wx.showToast({title:'缓存已清除',icon:'none'});}}});},
onLogout(){m.api.logout().catch(e=>wx.showToast({title:e.message,icon:'none'})).finally(()=>wx.navigateTo({url:'/pages/login/index'}));},
// 账户与安全里不再出现「请致电客服」之类的引导弹窗，全部改为会员自助处理
onUnavailable(e){const label=String(e.currentTarget.dataset.label||'').replace(/\s/g,'');if(/手机/.test(label)){this.onPhoneEdit();return;}
// 注销：自助提交，不让用户打电话。确认后直达「意见反馈」页，由平台在后台处理
if(/注销/.test(label)){wx.showModal({title:'注销账号',content:'注销后将清除账户资料且无法恢复，历史订单按法规要求保留。确认提交注销申请吗？',confirmText:'提交申请',confirmColor:'#c0392b',success:r=>{if(r.confirm)wx.navigateTo({url:'/pages/requests/index?type=feedback'});}});return;}
d.notice('账户与安全','当前使用微信身份登录，登录与支付均由微信统一校验，无需在本小程序另行设置密码。');},
// —— 修改手机号：会员自助修改，不再让用户打电话找客服 ——
// 两条通道，后端都已就绪（backend/phone-auth.mjs）：
//   1) 微信手机号快速验证（open-type="getPhoneNumber"）：一键换成微信绑定的号，无短信成本，优先走它；
//   2) 短信验证码：能换成任意号码，但依赖服务端配好腾讯云 SMS；未配置时后端回 mode='dev-log'，
//      前端据此拦住，避免"点了发送却收不到码"的误解。
// 手机号是联系资料与「发券按手机号找人」的辅助匹配，不参与登录（微信登录走 openid），
// 因此改号不会丢订单、不会影响会员身份；若新号已属于另一个会员，后端按规则合并空账号并下发新 token。
onPhoneEdit(){const profile=(this.data.center&&this.data.center.profile)||{};const raw=String(profile.phone||this.data.phone||'');this.setData({phoneEditing:true,phoneDraft:'',phoneCode:'',phoneError:'',phoneMode:'',phoneMasked:raw?raw.slice(0,3)+'****'+raw.slice(-4):''});// 手机号属隐私信息：先取得隐私保护指引同意，避免点授权按钮时被微信直接拒绝
privacy.grant(typeof wx==='undefined'?null:wx,'需要同意用户隐私保护指引，才能使用手机号授权').catch(()=>{});},
onPhoneInput(e){this.setData({phoneDraft:String(e.detail.value||'').replace(/\D/g,'').slice(0,11),phoneError:''});},
onPhoneCodeInput(e){this.setData({phoneCode:String(e.detail.value||'').replace(/\D/g,'').slice(0,6),phoneError:''});},
onPhoneCancel(){if(this.data.saving||this.data.phoneSending)return;this.setData({phoneEditing:false,phoneDraft:'',phoneCode:'',phoneError:'',phoneMode:''});},
// 微信手机号快速验证：e.detail.code 是一次性凭证，交服务端换号并绑定（不落地、不外传）
onWechatPhone(e){const code=e&&e.detail&&e.detail.code;if(!code){const msg=String((e&&e.detail&&e.detail.errMsg)||'');this.setData({phoneError:/deny|cancel/.test(msg)?'已取消授权，也可以稍后再改':'没拿到微信手机号，请重试或改用验证码'});return;}if(this.data.saving)return;this.setData({saving:true,phoneError:''});m.api.request('member/phone/bind','POST',{code},true).then(r=>{if(r&&r.merged&&r.token)m.api.adoptSession(r);this.setData({phoneEditing:false,phoneDraft:'',phoneCode:'',phoneError:'',saving:false});wx.showToast({title:r&&r.merged?'已合并到原会员账号':'手机号已更新',icon:'none'});this.load();}).catch(err=>this.setData({saving:false,phoneError:(err&&err.message)||'手机号更新失败'}));},
onSendCode(){const phone=String(this.data.phoneDraft||'').trim();if(!/^1[3-9]\d{9}$/.test(phone)){this.setData({phoneError:'请输入 11 位手机号'});return;}if(this.data.phoneSending)return;this.setData({phoneSending:true,phoneError:''});m.api.request('auth/sms-send','POST',{phone},false).then(r=>{this.setData({phoneSending:false,phoneMode:(r&&r.mode)||''});if(r&&r.dev){this.setData({phoneError:'短信通道尚未开通，请先用上面的「微信绑定手机号」'});return;}wx.showToast({title:'验证码已发送',icon:'none'});}).catch(err=>this.setData({phoneSending:false,phoneMode:'',phoneError:(err&&err.message)||'验证码发送失败'}));},
onPhoneSave(){const phone=String(this.data.phoneDraft||'').trim(),code=String(this.data.phoneCode||'').trim();if(!/^1[3-9]\d{9}$/.test(phone)){this.setData({phoneError:'请输入 11 位手机号'});return;}if(!/^\d{6}$/.test(code)){this.setData({phoneError:'请输入 6 位验证码'});return;}if(this.data.saving)return;this.setData({saving:true,phoneError:''});m.api.request('member/phone/bind-code','POST',{phone,code},true).then(r=>{if(r&&r.merged&&r.token)m.api.adoptSession(r);this.setData({phoneEditing:false,phoneDraft:'',phoneCode:'',phoneError:'',saving:false});wx.showToast({title:'手机号已更新',icon:'none'});this.load();}).catch(err=>this.setData({saving:false,phoneError:(err&&err.message)||'手机号更新失败'}));},
onProtocol(e){const type=e.currentTarget.dataset.type==='privacy'?'privacy':'terms';wx.navigateTo({url:'/pages/agreement/index?type='+type});}
});
