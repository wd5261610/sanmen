const api = require('../../utils/api');
const design = require('../../utils/design');

// 合作方核销端：度假酒店前台 / 酒店餐厅 / 渔船码头。
//
// 三个约束写死在服务端，前端只是照做：
//   ① 账号只能核自己场所的权益（酒店核不了餐券）；
//   ② 一次只核一个权益项，数量可多（餐券一次可以核 2 张）；
//   ③ 券过期、或剩余次数不足，直接拒绝。
// 页面不显示订单金额与会员手机号——合作方不需要知道这些。
const TOKEN_KEY = 'fhboss_venue_token';

Page({
  data: {
    statusBarHeight: 24, navigationHeight: 44,
    logged: false, username: '', password: '', profile: null,
    code: '', ticket: null, items: [], qty: {}, loading: false, error: '', message: ''
  },

  onLoad() {
    design.init(this, '套餐核销');
    const token = wx.getStorageSync(TOKEN_KEY) || '';
    if (token) return this.restore(token);
    return null;
  },

  restore(token) {
    return api.venue('profile', 'GET', undefined, token).then(profile => {
      this.setData({ logged: true, profile });
    }).catch(() => {
      wx.removeStorageSync(TOKEN_KEY);
      this.setData({ logged: false });
    });
  },

  onInput(event) {
    this.setData({ [event.currentTarget.dataset.field]: event.detail.value, error: '' });
  },

  onLogin() {
    const username = String(this.data.username || '').trim(), password = String(this.data.password || '');
    if (!username || !password) { this.setData({ error: '请填写账号与密码' }); return Promise.resolve(); }
    this.setData({ loading: true, error: '' });
    return api.venue('login', 'POST', { username, password }).then(result => {
      wx.setStorageSync(TOKEN_KEY, result.token);
      this.setData({ logged: true, profile: result.profile, password: '', loading: false });
    }).catch(error => this.setData({ loading: false, error: (error && error.message) || '登录失败' }));
  },

  onLogout() {
    wx.removeStorageSync(TOKEN_KEY);
    this.setData({ logged: false, profile: null, ticket: null, items: [], code: '' });
  },

  onScan() {
    return wx.scanCode({
      scanType: ['qrCode'],
      success: result => this.inspect(result.result || ''),
      fail: () => this.setData({ error: '扫码已取消' })
    });
  },

  onCodeInput(event) { this.setData({ code: event.detail.value, error: '' }); },

  onSearch() {
    const code = String(this.data.code || '').trim();
    if (!code) { this.setData({ error: '请扫码或输入券码' }); return Promise.resolve(); }
    if (this.data.loading) return Promise.resolve();
    wx.hideKeyboard();
    return this.inspect(code);
  },

  inspect(code, keepMessage = false) {
    const token = wx.getStorageSync(TOKEN_KEY) || '';
    if (!token) { this.setData({ logged: false, error: '请先登录' }); return Promise.resolve(); }
    this.setData({ loading: true, error: '', message: keepMessage ? this.data.message : '' });
    return api.venue('inspect', 'POST', { code }, token).then(view => {
      const qty = {};
      (view.items || []).forEach(row => { qty[row.id] = row.remaining > 0 ? 1 : 0; });
      this.setData({ ticket: view, items: view.items || [], qty, code, loading: false }, () => {
        // 查询结果在扫码卡下方，手机上键盘会挡住；收起键盘并滚到券卡，避免看起来“没反应”。
        wx.hideKeyboard();
        wx.nextTick(() => wx.pageScrollTo({ selector: '#ticketCard', duration: 300, offsetTop: -12 }));
      });
    }).catch(error => this.setData({ loading: false, error: (error && error.message) || '券码读取失败', ticket: null, items: [] }, () => {
      wx.hideKeyboard();
      wx.nextTick(() => wx.pageScrollTo({ selector: '.error-box', duration: 300, offsetTop: -12 }));
    }));
  },

  onStep(event) {
    const { id, step } = event.currentTarget.dataset;
    const item = this.data.items.find(row => row.id === id);
    if (!item) return;
    const next = Math.max(0, Math.min(item.remaining, Number(this.data.qty[id] || 0) + Number(step)));
    this.setData({ ['qty.' + id]: next });
  },

  onRedeem(event) {
    const id = event.currentTarget.dataset.id;
    const item = this.data.items.find(row => row.id === id);
    if (!item) return Promise.resolve();
    const qty = Number(this.data.qty[id] || 0);
    if (qty < 1) { this.setData({ error: '请选择核销数量' }); return Promise.resolve(); }
    const token = wx.getStorageSync(TOKEN_KEY) || '';
    this.setData({ loading: true, error: '' });
    return api.venue('redeem', 'POST', { code: this.data.code, itemId: id, qty, version: item.version }, token).then(result => {
      this.setData({ loading: false, message: result.kindName + ' 核销 ' + result.qty + ' 次成功，本项还剩 ' + result.remaining + ' 次' });
      return this.inspect(this.data.code);
    }).catch(error => this.setData({ loading: false, error: (error && error.message) || '核销失败' }));
  },

  onClear() { this.setData({ ticket: null, items: [], code: '', qty: {}, error: '', message: '' }); },
  onBack() { design.back(); }
});
