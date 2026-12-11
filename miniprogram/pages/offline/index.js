const api = require('../../utils/api');
const design = require('../../utils/design');
const routes = require('../../utils/design-routes');
const navigation = require('../../utils/main-navigation');
const nearby = require('../../utils/nearby-stores');
const { selectTab } = require('../../utils/layout');
// 本页是底栏第 3 项（tab 页），只负责门店列表。
// 门店主页、商品、下单、核销等视图都在 pages/offline-detail，用 navigateTo 打开（tab 页不能带参数跳转）。
const storeCard = row => ({ ...row, image: api.image(row.image || row.coverImage || '/assets/detail-hero-photo.png') });
Page({
  data: { view: 'list', title: '门店热卖', stores: [], keyword: '', category: '全部', categories: ['全部', '海鲜餐饮', '礼盒自提'], loading: false, error: '', locating: false, locationState: 'idle', locationText: '', hasNearby: false, privacyVisible: false, privacyName: '', statusBarHeight: 24, navigationHeight: 44 },
  onLoad() {
    design.init(this, '门店热卖');
    if (typeof wx.setBackgroundTextStyle === 'function') wx.setBackgroundTextStyle({ textStyle: 'light' });
    if (typeof wx.setNavigationBarColor === 'function') wx.setNavigationBarColor({ frontColor: '#ffffff', backgroundColor: '#0c4da4' });
  },
  onShow() {
    this.visible = true; selectTab(this, 2); this.load();
    if (!this.locationAttempted || this.data.locationState === 'ready' && Date.now() - this.locationAt > 60000) this.locate();
  },
  onHide() { this.visible = false; },
  onUnload() { this.visible = false; this.disposed = true; },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onRetry() { this.load(); },
  load() {
    if (this.loadingRequest) return this.loadingRequest;
    this.setData({ loading: true, error: '' });
    this.loadingRequest = api.request('shop/offline/stores').then(rows => {
      this.allStores = rows.map(storeCard); this.filterStores();
    }).catch(error => this.setData({ error: error.message })).finally(() => { this.loadingRequest = null; this.setData({ loading: false }); });
    return this.loadingRequest;
  },
  filterStores() {
    const q = this.data.keyword.trim().toLowerCase(), category = this.data.category;
    const matched = (this.allStores || []).filter(row => (category === '全部' || row.category === category) && [row.name, row.city, row.address, ...(row.productNames || [])].join(' ').toLowerCase().includes(q));
    const stores = nearby.rankStores(matched, this.location);
    this.setData({ stores, hasNearby: stores.some(s => s.distance !== null), ...(this.data.locationState === 'ready' ? { locationText: stores.some(s => s.distance !== null) ? '已按距离由近到远推荐' : '已定位，门店地图位置待完善' } : {}) });
  },
  locate() {
    if (this.data.locating) return Promise.resolve();
    this.locationAttempted = true; this.setData({ locating: true, locationState: 'loading', locationText: '正在定位，为你寻找最近门店…' });
    return nearby.privacySetting(wx).then(setting => {
      if (this.disposed) return null;
      if (setting.needAuthorization) { this.location = null; this.setData({ privacyVisible: true, privacyName: (setting.privacyContractName || '隐私保护指引').replace(/^《|》$/g, ''), locationState: 'privacy', locationText: '同意位置隐私授权后，可推荐最近门店' }); this.filterStores(); return null; }
      return nearby.requestLocation(wx);
    }).then(point => {
      if (!point || this.disposed) return;
      this.location = point; this.locationAt = Date.now(); this.setData({ locationState: 'ready' }); this.filterStores();
    }).catch(error => {
      if (this.disposed) return;
      this.location = null; this.setData({ locationState: error.state, locationText: error.message }); this.filterStores();
    }).finally(() => { if (!this.disposed) this.setData({ locating: false }); });
  },
  onLocate() {
    if (this.data.locating) return;
    if (this.data.locationState === 'denied' && typeof wx.openSetting === 'function') { wx.openSetting({ success: result => { if (result.authSetting && result.authSetting['scope.userLocation']) this.locate(); } }); return; }
    return this.locate();
  },
  onPrivacyAgree() { this.setData({ privacyVisible: false }); return this.locate(); },
  onPrivacyCancel() { this.location = null; this.setData({ privacyVisible: false, locationState: 'privacy', locationText: '未开启定位，仍可浏览全部门店' }); this.filterStores(); },
  onPrivacyDocument() { if (typeof wx.openPrivacyContract === 'function') wx.openPrivacyContract({ fail: () => design.notice('暂未打开隐私指引', '请稍后重试，仍可继续浏览门店。') }); },
  onKeyword(event) { this.setData({ keyword: event.detail.value }); this.filterStores(); },
  onCategory(event) { this.setData({ category: event.currentTarget.dataset.category }); this.filterStores(); },
  onStore(event) { routes.open('/pages/offline-detail/index?view=store&id=' + encodeURIComponent(event.currentTarget.dataset.id)); },
  switchTab: navigation.switchTab
});
