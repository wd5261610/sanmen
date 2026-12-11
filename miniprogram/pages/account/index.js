const { headerMetrics, selectTab } = require('../../utils/layout');
const account = require('../../data/account');
const api = require('../../utils/api');
const design = require('../../utils/design');
const routes = require('../../utils/design-routes');
const groupRules = require('../../utils/group-rules');
const { reportingPointsDisplay } = require('../../utils/amount');
const invitePoster = require('../../utils/invite-poster');
const wechatNickname = require('../../utils/wechat-nickname');
/**
 * 认购凭证只对「买过特惠套餐」的会员显示。
 *
 * 自营专区 2026-12-07 起不再产生凭证，只买自营的会员这里是 0.00——
 * 显示一个恒为 0 的数字只会让人以为权益没到账，所以整块隐藏。
 * 金额可能是 '27600.00' 或带千分位的展示值，先去掉分隔符再判断。
 */
function certificateVisible(value) {
  const amount = Number(String(value === undefined || value === null ? '' : value).replace(/[,，\s]/g, ''));
  return Number.isFinite(amount) && amount > 0;
}
/** 赠券金额展示：200.00 → 200，避免分享面板上出现多余的小数 */
function trimYuan(value, fallback) {
  const text = String(value === undefined || value === null || value === '' ? fallback : value).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return String(fallback || '');
  return text.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}
/** 分享面板的赠券文案：金额来自后端规则，giftReady 为假说明现在分享新会员拿不到券 */
function giftPresentation(invitation) {
  const blocked = Boolean(invitation) && invitation.giftBlocked === true;
  return {
    giftText: trimYuan(invitation?.giftAmountYuan, '200'),
    giftAvailableText: trimYuan(invitation?.giftAvailableYuan, '0'),
    giftShort: Boolean(invitation) && invitation.giftReady === false,
    giftBlocked: blocked,
    giftBlockedText: blocked ? (invitation.giftBlockedMessage || '你的抵扣券已用完，暂时无法邀请新会员') : ''
  };
}
Page({
  data: { ...account, nicknameOpen:false,nicknameFocus:false,nicknameReady:false,nicknameDraft:'',nicknameLoading:false,nicknameSaving:false,nicknameReviewing:false,nicknameError:'', invitation:null,shareQrPath:'',posterFile:'',posterLoading:false,shareError:'',posterError:'',savingPoster:false,giftText:'200',giftAvailableText:'0',giftShort:false,giftBlocked:false,giftBlockedText:'',localTestSwitchAvailable:false,localTestOpen:false,localTestLoading:false,localTestSwitching:false,localTestMembers:[],localTestCurrentId:'', subscriptionCertificate: '—', showCertificate: false, activityNotice:groupRules.notice(null), avatarPath:"/assets/account-avatar.png", activityOverlay:false, statusBarHeight: 24, navigationHeight: 44, heroHeight: 224, compactHeaderHeight: 105, compact: false, shareOpen:false,sharePoster:false,shareName:'',memberLoading:false,connectionError: '', backendConnected: false, gateNeedInvite: false, pickupServices: [], activitySubtitle: '', points: '0.00', activityDate: groupRules.period() },
  onLoad() {
    const metrics = headerMetrics();
    const width = wx.getWindowInfo().windowWidth || 375;
    this.collapseThreshold = width * 180 / 750;
    if (api.enabled() && !this.data.backendConnected) this.setData({ profile: { name: '正在读取会员…', memberId: '', level: '', mall: '渔洲易选' }, balances: this.data.balances.map(b => ({ ...b, value: '—' })), activityStats: this.data.activityStats.map(s => ({ ...s, value: 0 })), orderStates: this.data.orderStates.map(s => ({ ...s, count: 0 })) });
    this.setData({ ...metrics, heroHeight: metrics.statusBarHeight + metrics.navigationHeight + width * 261 / 750, compactHeaderHeight: metrics.statusBarHeight + metrics.navigationHeight + width * 63 / 750 });
  },
  onShow() {
    selectTab(this, 4);
    this.setShareNavigation(this.data.shareOpen || this.data.localTestOpen);
    return this.loadAccount();
  },
  loadAccount() {
    if (!api.enabled()) return Promise.resolve();
    if (this.accountRequest) return this.accountRequest;
    this.setData({ memberLoading: true });
    // A statistics error must not discard a successfully loaded member profile.
    // 首屏不强行拉起授权登录：未登录时安静降级为游客态（提示「请先使用微信登录」），
    // 用户点具体功能时再由对应动作引导授权，符合「先浏览、后授权」的审核口径。
    this.accountRequest = Promise.all([
      api.request('member/profile', 'GET', undefined, true, { silent: true }),
      api.request('member/center', 'GET', undefined, true, { silent: true }).catch(() => null),
      typeof api.authConfig === 'function' ? api.authConfig().catch(() => null) : Promise.resolve(null),
      // 自提核销台入口：只有被平台授权了自提点/门店的核销员才显示，普通会员看不到这一栏
      api.request('member/offline/staff', 'GET', undefined, true, { silent: true }).catch(() => null)
    ]).then(([data, center, auth, staff]) => {
      if (!data || !data.profile || !data.profile.memberId) throw Error('会员资料读取失败，请重新连接');
      const activity = center && center.activity;
      const points = center && center.accounts.find(a => a.id === 'currency_lmt');
      this.setData({
        localTestSwitchAvailable: Boolean(auth && auth.mode === 'local-demo' && auth.localDemo && auth.localTestSwitch),
        profile: data.profile, shareName: data.profile.name, invitation: data.invitation || null, hasOfflineMerchant: Boolean(data.hasOfflineMerchant),
        ...giftPresentation(data.invitation),
        subscriptionCertificate: data.subscriptionCertificate ?? '—',
        showCertificate: certificateVisible(data.subscriptionCertificate),
        balances: this.data.balances.map(b => { if (b.id === 'quota') return { ...b, value: points ? reportingPointsDisplay(points.value) : '—' }; const value = (data.balances.find(x => x.id === b.id) || {}).value || '0.00'; return { ...b, value: ['reportingPoints','consumption'].includes(b.id) ? reportingPointsDisplay(value) : value }; }),
        points: points ? reportingPointsDisplay(points.value) : '—',
        orderStates: this.data.orderStates.map(s => ({ ...s, count: data.counts[s.id] || 0, channel: data.offlineCounts && data.offlineCounts[s.id] > 0 && data.counts[s.id] === data.offlineCounts[s.id] ? 'offline' : 'online' })),
        activityStats: this.data.activityStats.map(s => ({ ...s, name: s.id === 'teams' ? '已成团' : s.name, value: activity ? activity[s.id] || 0 : 0 })),
        activitySubtitle: '你已获得活动参加资格',
        activityNotice: groupRules.notice(activity && activity.rule, center && center.activityNotice && center.activityNotice.period),
        activityDate: groupRules.period(center && center.activityNotice && center.activityNotice.period),
        backendConnected: true, connectionError: '', gateNeedInvite: Boolean(center && center.gate && center.gate.needInvite),
        pickupServices: staff && Array.isArray(staff.stores) && staff.stores.length
          ? [{ id: 'pickupStaff', name: '核销台', image: '/assets/account-merchant-guide.png' }]
          : []
      });
      const avatar = (center && center.profile && center.profile.avatar) || data.profile.avatar;
      if (avatar) design.media(avatar).then(avatarPath => this.setData({ avatarPath })).catch(() => {});
      if (auth?.mode === 'wechat' && data.profile.name === '微信会员' && !this.nicknamePrompted) this.onNickname();
    }).catch(error => this.setData({
      profile: { name: '暂未连接', memberId: '', level: '', mall: '渔洲易选' }, shareName: '', invitation: null,
      ...giftPresentation(null),
      subscriptionCertificate: '—',
      showCertificate: false,
      balances: this.data.balances.map(b => ({ ...b, value: '—' })), points: '—',
      orderStates: this.data.orderStates.map(s => ({ ...s, count: 0 })),
      activityStats: this.data.activityStats.map(s => ({ ...s, value: 0 })), activitySubtitle: '活动信息暂未连接',
      backendConnected: false, hasOfflineMerchant: false, localTestSwitchAvailable:false, gateNeedInvite: false, connectionError: error.message
    })).finally(() => { this.accountRequest = null; this.setData({ memberLoading: false }); });
    return this.accountRequest;
  },
  onPageScroll(event) {
    const compact = event.scrollTop > this.collapseThreshold;
    if (compact !== this.data.compact) this.setData({ compact });
  },
  onProfile() { routes.open('/pages/avatar/index' ); },
  onNickname() {
    if (!this.data.backendConnected || this.data.nicknameOpen) return;
    this.nicknamePrompted = true;
    if (typeof wx.canIUse === 'function' && !wx.canIUse('input.type.nickname')) { wx.showToast({ title:'请更新微信后选择微信昵称',icon:'none' }); return; }
    const generation = this.nicknameGeneration = (this.nicknameGeneration || 0) + 1;
    this.setData({ nicknameOpen:true,nicknameReady:false,nicknameLoading:true,nicknameSaving:false,nicknameReviewing:false,nicknameError:'',nicknameDraft:'' }); this.setShareNavigation(true);
    return api.request('member/center','GET',undefined,true).then(center => {
      if (generation !== this.nicknameGeneration || !this.data.nicknameOpen) return;
      if (center.profile.memberId !== this.data.profile.memberId) throw new Error('会员身份已变化，请重新打开');
      this.nicknameProfile = center.profile;
      this.nicknameReview = wechatNickname.review({ initial:center.profile.name,onState:state=>{ if(generation===this.nicknameGeneration) this.setData({nicknameReviewing:state.reviewing,nicknameError:state.error}); } });
      this.setData({ nicknameLoading:false,nicknameReady:true });
      // 打开即聚焦：微信键盘与昵称候选直接弹出，用户点一下候选名就完成。
      setTimeout(()=>{ if(this.data.nicknameOpen&&this.data.nicknameReady)this.setData({nicknameFocus:true}); },240);
    }).catch(error=>{if(generation===this.nicknameGeneration)this.setData({nicknameLoading:false,nicknameError:error.message});});
  },
  onNicknameInput(e) { this.nicknameReview?.input(e.detail.value); this.setData({nicknameDraft:e.detail.value}); },
  onNicknameBlur(e) {
    const value=e.detail?.value;
    this.nicknameReview?.blur(value);
    if(typeof value==='string'&&value.trim())return this.saveNicknameValue(value);
  },
  onNicknameConfirm(e) { if(typeof wx.hideKeyboard==='function')wx.hideKeyboard();return this.onNicknameBlur(e); },
  onNicknameReview(e) { this.nicknameReview?.verdict(e.detail);if(e.detail?.pass===true&&this.data.nicknameOpen&&typeof wx.hideKeyboard==='function')wx.hideKeyboard();return this.nicknameJob; },
  saveNicknameValue(value) {
    if (this.nicknameJob) return this.nicknameJob;
    if (!this.data.nicknameOpen || !this.nicknameReview || !this.nicknameProfile) return;
    const generation=this.nicknameGeneration,profile=this.nicknameProfile;
    this.setData({nicknameError:''});
    const job=this.nicknameReview.confirm(value).then(name=>{
      if(generation!==this.nicknameGeneration||!this.data.nicknameOpen)throw new Error('昵称设置已取消');
      this.setData({nicknameSaving:true});
      return api.request('member/profile','PUT',wechatNickname.profileUpdate(profile,name),true);
    }).then(()=>{
      if(generation!==this.nicknameGeneration)return;
      this.resetNickname();wx.showToast({title:'已使用所选昵称',icon:'none'});return this.loadAccount();
    }).catch(error=>{if(generation===this.nicknameGeneration)this.setData({nicknameError:error.message});}).finally(()=>{if(this.nicknameJob===job)this.nicknameJob=null;if(generation===this.nicknameGeneration)this.setData({nicknameSaving:false});});
    this.nicknameJob=job;return job;
  },
  onCloseNickname() { if(!this.data.nicknameSaving)this.resetNickname(); },
  resetNickname() {
    this.nicknameGeneration=(this.nicknameGeneration||0)+1;this.nicknameReview?.dispose();this.nicknameReview=null;this.nicknameProfile=null;this.nicknameJob=null;
    this.setData({nicknameOpen:false,nicknameFocus:false,nicknameSaving:false,nicknameLoading:false,nicknameReviewing:false});this.setShareNavigation(this.data.shareOpen||this.data.localTestOpen);
  },
  onOpenLocalTests() {
    if(!this.data.localTestSwitchAvailable||this.data.memberLoading||this.data.localTestLoading||this.data.localTestSwitching)return;
    this.setData({localTestOpen:true,localTestLoading:true,localTestMembers:[]});this.setShareNavigation(true);
    return api.request('auth/local-members','GET',undefined,true).then(data=>this.setData({localTestMembers:data.rows,localTestCurrentId:data.currentId})).catch(error=>{this.onCloseLocalTests();design.notice('测试会员读取失败',error.message);}).finally(()=>this.setData({localTestLoading:false}));
  },
  onCloseLocalTests() { if(this.data.localTestSwitching)return;this.setData({localTestOpen:false});this.setShareNavigation(this.data.shareOpen); },
  onSelectLocalTest(e) {
    if(this.data.localTestSwitching)return;
    const id=e.currentTarget.dataset.id;
    if(id===this.data.localTestCurrentId){this.onCloseLocalTests();return;}
    this.setData({localTestSwitching:true});
    return api.switchLocalMember(id).then(profile=>{this.setData({localTestOpen:false,avatarPath:'/assets/account-avatar.png',profile:{...this.data.profile,name:profile.name,memberId:profile.memberId},shareName:profile.name,balances:this.data.balances.map(b=>({...b,value:'—'})),subscriptionCertificate:'—',showCertificate:false,points:'—',hasOfflineMerchant:false,orderStates:this.data.orderStates.map(s=>({...s,count:0})),activityStats:this.data.activityStats.map(s=>({...s,value:0}))});this.setShareNavigation(false);return this.loadAccount();}).then(()=>wx.showToast({title:'测试会员已切换',icon:'none'})).catch(error=>design.notice('切换未完成',error.message)).finally(()=>this.setData({localTestSwitching:false}));
  },
  onCopyId() { wx.setClipboardData({ data: this.data.profile.memberId, success: () => wx.showToast({ title: '会员ID已复制', icon: 'none' }) }); },
  onMessages: routes.unavailable,
  onSettings() { routes.open('/pages/member-center/index?view=settings' ); },
  onMall: routes.unavailable,
  onOverview() { routes.open('/pages/wallet/index?currency=currency_cny'); },
  onBalance(event) {
    const currency = { electronic: 'currency_cny', consumption: 'currency_xfq', reportingPoints: 'currency_bdjf', quota: 'currency_lmt' }[event.currentTarget.dataset.id];
    if (currency) routes.open('/pages/wallet/index?currency=' + currency);
    else routes.unavailable();
  },
  onOrders() { routes.open('/pages/orders/index' ); },
  onOfflineStaff() { routes.open('/pages/offline-detail/index?view=staff'); },
  onOfflineMerchant() { routes.open('/pages/offline-detail/index?view=merchant'); },
  onOrderState(event) {
    const state = this.data.orderStates.find(item => item.id === event.currentTarget.dataset.id);
    if (state) routes.open('/pages/orders/index?state=' + encodeURIComponent(state.id) + '&channel=' + (state.channel || 'online') );
  },
  onActivityInfo() { this.setData({ activityOverlay:true }); },
  onCloseActivity() { this.setData({ activityOverlay:false }); },
  onParticipate() {
    if (this.participating || this.data.localTestSwitching) return;
    this.participating = true;
    return this.loadAccount().then(() => {
      if (this.data.backendConnected && this.data.profile.memberId) routes.open('/pages/group-join/index');
      else design.notice('暂不能参加', this.data.connectionError || '请先登录成为会员后再参加活动');
    }).finally(() => { this.participating = false; });
  },
  onActivityStat() { routes.open('/pages/group-join/index?results=1'); },
  onIgnore(){},
  setShareNavigation(hidden) {
    const tab = typeof this.getTabBar === 'function' && this.getTabBar();
    if (tab) tab.setData({ hidden });
  },
  onOpenShare() {
    this.setData({ shareOpen: true, sharePoster: false, shareError: '' });
    this.setShareNavigation(true);
    if (!this.data.backendConnected) return this.loadAccount();
  },
  onCloseShare() { this.shareGeneration = (this.shareGeneration || 0) + 1; this.saveAfterRender = false; this.setData({ shareOpen: false, sharePoster: false, posterLoading:false,shareQrPath:'',posterFile:'',shareError:'',posterError:'' }); this.setShareNavigation(false); },
  // 赠券金额固定、由后端规则下发：分享面板不再需要会员填写，直接给分享/海报入口
  // 服务重启/升级那几秒会拿到网关 5xx；小程序码接口是幂等的，静默重试一次比直接把报错甩给用户体面。
  fetchInviteQr(retried) {
    return api.request('member/invitation/qrcode','POST',{},true).catch(error => {
      if (retried || !error.gateway) throw error;
      return new Promise(resolve => setTimeout(resolve, 900)).then(() => this.fetchInviteQr(true));
    });
  },
  onPoster() {
    if (this.data.posterLoading) return;
    if (!this.data.invitation) { wx.showToast({ title: '请先使用微信会员登录后生成邀请', icon:'none' }); return; }
    // 未激活会员（consumerStatus=pending）后端会拒绝出码，避免把新人挂在一条到不了总账号的断链上。
    // 这里先拦一道：否则会弹出一张没有小程序码的空海报，用户只会觉得功能坏了。
    if (this.data.gateNeedInvite || !this.data.invitation.code) { wx.showToast({ title: '会员身份待完善，完成会员登记后可生成邀请海报', icon: 'none', duration: 2500 }); return; }
    // 券不够时后端不给码（409），这里先拦一道，提示比等接口回来更直接
    if (this.data.giftBlocked) { wx.showToast({ title: this.data.giftBlockedText || '抵扣券已用完，暂时无法邀请新会员', icon: 'none', duration: 3000 }); return; }
    const generation = this.shareGeneration = (this.shareGeneration || 0) + 1;
    const current = () => generation === this.shareGeneration;
    this.setData({ sharePoster:true,posterLoading:true,shareError:'',posterError:'',posterFile:'',shareQrPath:'' });
    return this.fetchInviteQr(false).then(invitation => {
      if (!current()) return;
      return invitePoster.saveQrImage(invitation).then(qrPath => {
        if (!current()) return;
        this.setData({ invitation, ...giftPresentation(invitation), shareQrPath:qrPath });
        return invitePoster.renderPoster(this,invitation,qrPath).then(posterFile => {
          if (!current()) return;
          this.setData({ posterFile });
          if (posterFile && this.saveAfterRender) { this.saveAfterRender = false; return this.onSavePoster(); }
        }).catch(error => {
          // 二维码已经拿到，画面能看；但导出失败必须说出来，否则用户会以为点了保存却没反应。
          if (!current()) return;
          this.saveAfterRender = false;
          this.setData({ posterError: error.message || '海报图片生成失败，请点击重试' });
        });
      });
    }).catch(error => {
      if (!current()) return;
      // 403＝会员未激活：不要留一张空海报壳子，直接退回分享面板并把原因说出来
      if (error.status === 403) { this.setData({ shareError: '', sharePoster: false }); wx.showToast({ title: error.message, icon: 'none', duration: 2500 }); return; }
      this.setData({ shareError:error.message });
    }).finally(() => { if (current()) this.setData({ posterLoading:false }); });
  },
  onSavePoster() {
    if (this.data.savingPoster) return;
    // 还没导出成功（正在生成或刚才失败）：先按当前邀请信息重新出图，成了再落相册
    if (!this.data.posterFile) {
      if (this.data.posterLoading) return;
      this.saveAfterRender = true;
      return this.onPoster();
    }
    this.setData({ savingPoster:true });
    return invitePoster.saveToAlbum(this.data.posterFile)
      .then(() => wx.showToast({title:'已存入相册，下次可直接从相册转发',icon:'none'}))
      .catch(error => wx.showToast({title:error.message,icon:'none'}))
      .finally(()=>this.setData({savingPoster:false}));
  },
  onHidePoster() { this.shareGeneration = (this.shareGeneration || 0) + 1; this.saveAfterRender = false; this.setData({ sharePoster: false,posterLoading:false,posterFile:'',shareQrPath:'',shareError:'',posterError:'' }); },
  onShareLink() {
    if (!this.data.invitation) { wx.showToast({ title: '请先使用微信会员登录', icon:'none' }); return; }
  },
  onHide() { this.onCloseShare(); this.setData({localTestOpen:false}); this.resetNickname(); },
  onUnload() { this.onCloseShare(); this.setData({localTestOpen:false}); this.resetNickname(); },
  onService(event) {
    const service = this.data.promotions.concat(this.data.merchantServices, this.data.moreServices, this.data.pickupServices).find(item => item.id === event.currentTarget.dataset.id);
    if(service?.id==='share'){this.onOpenShare();return;}
    if(service?.id==='linked'&&!this.data.hasOfflineMerchant){wx.showToast({title:'当前账号未绑定门店',icon:'none'});return;}
    const urls = {stores:'/pages/offline/index',linked:'/pages/offline-detail/index?view=merchant',shop:'/pages/member-center/index?view=support',bank:'/pages/bank/index',contracts:'/pages/contract/index',address:'/pages/addresses/index',feedback:'/pages/requests/index?type=feedback',friends:'/pages/member-center/index?view=friends',support:'/pages/member-center/index?view=support',pickupStaff:'/pages/offline-detail/index?view=staff'};
    if (service && urls[service.id]) routes.open(urls[service.id]); else routes.unavailable();
  },
  onShareAppMessage() { return this.data.invitation ? { title: (this.data.invitation.name || '微信会员') + '邀请你加入渔洲易选', path: this.data.invitation.path } : { title: '渔洲易选商城', path: '/pages/home/index' }; }
});
