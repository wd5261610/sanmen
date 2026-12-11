const m = require('../../utils/member'), d = require('../../utils/design');
const navigation = require('../../utils/login-navigation');
const namePrompt = require('../../utils/name-prompt');
const notice = require('../../data/login-notice');
const pendingInvitation = require('../../utils/invitation-pending');
Page({
  data: { title: '微信登录', statusBarHeight: 24, navigationHeight: 44, name: '', password: '', agreed: false, noticeOpen: false, noticeParagraphs: notice.paragraphs, mode: '', configured: false, loading: true, saving: false, error: '', invitation: null, inviteCode: '', inviteLoading: false, inviteInvalid: false, inviteError: '' },
  onLoad(options = {}) { navigation.entered(); pendingInvitation.capture(options, m.api.baseUrl); this.returnTo = navigation.safeTarget(options.returnTo || (pendingInvitation.peek(m.api.baseUrl) ? '/pages/home/index' : undefined)); d.init(this, '微信登录'); this.load().then(() => this.bindIfSignedIn()); },
  onShow() { if (this.data.mode === 'wechat') this.loadInvitation(); },
  onBack() { this.leaving = true; navigation.cancel(); },
  onUnload() { this.disposed = true; if (!this.completed) { if (this.data.saving) m.api.logout().catch(() => {}); if (!this.leaving) navigation.cancel(); } },
  onRetry() { this.load(); },
  load() {
    this.setData({ loading: true, error: '' });
    return m.api.authConfig(true).then(s => { const current = s.mode !== 'wechat' || !s.loginNoticeVersion || s.loginNoticeVersion === notice.version; this.setData({ mode: s.mode, configured: current && s.configured && (s.mode !== 'local-demo' || s.localDemo), error: !current ? '登录说明已更新，请更新小程序后重试' : s.configured ? '' : '登录服务尚未就绪，请稍后重试' }); return this.loadInvitation(); }).catch(e => this.setData({ error: e.message })).finally(() => this.setData({ loading: false }));
  },
  loadInvitation() {
    const pending = pendingInvitation.peek(m.api.baseUrl);
    if (!pending) { this.setData({ invitation: null, inviteCode: '', inviteInvalid: false, inviteError: '', inviteLoading: false }); return Promise.resolve(); }
    if (this.inviteRequest) return this.inviteRequest;
    const changed = pending.code !== this.data.inviteCode || pending.invalid !== this.data.inviteInvalid;
    this.setData({ inviteCode: pending.code, invitation: null, inviteInvalid: pending.invalid, inviteError: pending.invalid ? '邀请标识不正确，请联系邀请人，或移除此邀请后登录' : '', inviteLoading: !pending.invalid, ...(changed ? { agreed: false } : {}) });
    if (pending.invalid) return Promise.resolve();
    this.inviteRequest = m.api.request('shop/invitation/' + pending.code).then(invitation => {
      // 固定赠券：200.00 → 200，登录页文案里不要多余小数
      const view = invitation && invitation.giftAmountYuan !== undefined
        ? { ...invitation, giftAmountYuan: String(invitation.giftAmountYuan).replace(/\.00$/, '') }
        : invitation;
      if (!this.disposed && pendingInvitation.peek(m.api.baseUrl)?.code === pending.code) this.setData({ invitation: view, inviteError: '' });
    }).catch(error => { if (!this.disposed && pendingInvitation.peek(m.api.baseUrl)?.code === pending.code) this.setData({ inviteError: error.message }); }).finally(() => { this.inviteRequest = null; if (!this.disposed) { this.setData({ inviteLoading: false }); if (pendingInvitation.peek(m.api.baseUrl)?.code !== pending.code) this.loadInvitation(); } });
    return this.inviteRequest;
  },
  onDiscardInvitation() { if (this.data.saving) return; pendingInvitation.clear(m.api.baseUrl, this.data.inviteCode); this.setData({ agreed: false }); return this.loadInvitation(); },
  /**
   * 扫海报进来时，这个微信很可能已经登录过（先点登录、之后才扫老会员的码）。
   * 这种情况下不再要求他重新点一遍微信登录，直接把邀请码补绑上：绑成功即成为正式会员。
   * 已经是正式会员时后端返回 409「你已经是正式会员，推荐人不可更换」，
   * 这里清掉待处理邀请并说明一次，避免同一条码每次进来都打扰。
   */
  bindIfSignedIn() {
    const pending = pendingInvitation.peek(m.api.baseUrl);
    if (!pending || !pending.code || pending.invalid || this.binding || this.completed) return Promise.resolve();
    if (typeof m.api.signedIn !== 'function' || !m.api.signedIn()) return Promise.resolve();
    this.binding = true;
    return m.api.request('member/invitation/bind', 'POST', { code: pending.code }, true, { silent: true }).then(result => {
      pendingInvitation.clear(m.api.baseUrl, pending.code);
      if (this.disposed) return;
      this.completed = true;
      wx.showToast({ title: '已绑定邀请人' + (result && result.inviterName ? '：' + result.inviterName : '') + '，会员身份已激活', icon: 'none' });
      setTimeout(() => { if (!this.disposed) navigation.finish(this.returnTo); }, 900);
    }).catch(error => {
      if (this.disposed || error.code === 'LOGIN_REQUIRED') return;
      pendingInvitation.clear(m.api.baseUrl, pending.code);
      this.completed = true;
      wx.showModal({ title: '邀请未生效', content: error.message || '推荐关系不可变更', showCancel: false, complete: () => { if (!this.disposed) navigation.finish(this.returnTo); } });
    }).finally(() => { this.binding = false; });
  },
  onField: m.field,
  onAgree() { this.setData({ agreed: !this.data.agreed }); },
  onTerms() { wx.navigateTo({ url: '/pages/agreement/index?type=terms' }); },
  onPrivacy() { wx.navigateTo({ url: '/pages/agreement/index?type=privacy' }); },
  onLogin() {
    if (this.data.saving || this.data.loading || this.data.inviteLoading || !this.data.configured || this.data.inviteInvalid || this.data.inviteCode && !this.data.invitation) return;
    // 邀请人券不够时不让登录：后端会 409，白跑一趟授权还不如当场说清楚
    if (this.data.invitation && this.data.invitation.giftBlocked) { this.setData({ error: this.data.invitation.giftBlockedMessage || '邀请人抵扣券已用完，暂时无法完成邀请注册' }); return; }
    if (!this.data.agreed) { this.setData({ error: '请先阅读并勾选登录说明' }); return; }
    this.setData({ saving: true, error: '' });
    return m.api.login({ agreed: true, ...(this.data.inviteCode ? { inviteCode: this.data.inviteCode } : {}) }).then(() => { if (this.disposed || this.leaving) return m.api.logout().catch(() => {}); const result = m.api.lastInvitationResult?.(); if (result?.status === 'existing-member') { pendingInvitation.clear(m.api.baseUrl, this.data.inviteCode); wx.showToast({ title: result.reason || '你已经是正式会员', icon: 'none' }); } else if (result?.status === 'gift-unavailable') { pendingInvitation.clear(m.api.baseUrl, this.data.inviteCode); wx.showToast({ title: result.reason || '邀请人抵扣券已用完', icon: 'none', duration: 3000 }); } else if (result?.status === 'bound') { pendingInvitation.clear(m.api.baseUrl, this.data.inviteCode); wx.showToast({ title: result.late ? '已绑定邀请人，会员身份已激活' : result?.reward?.status === 'issued' ? '已获赠 ' + result.reward.amountYuan + ' 抵扣券' : '推荐关系已建立，赠券未发放', icon: 'none' }); } this.completed = true; const finish = () => { if (!this.disposed) navigation.finish(this.returnTo); }; namePrompt.maybePrompt().then(r => { if (r === 'saved' && typeof wx.showToast === 'function') wx.showToast({ title: '姓名已保存', icon: 'none' }); }).catch(() => {}).then(finish);}).catch(e => { if (!this.disposed && !this.leaving) this.setData({ error: e.message }); }).finally(() => { if (!this.disposed) this.setData({ saving: false }); });
  },
  onHelp() { require('../../utils/design-routes').unavailable(); },
  onUnavailable() { d.notice('登录方式', '当前支持微信身份登录；手机号验证码、用户名密码登录与密码找回尚未配置。'); },
  onProtocol() { this.setData({ noticeOpen: !this.data.noticeOpen }); }
});
