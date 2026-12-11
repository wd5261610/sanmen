const api = require('../../utils/api');
const design = require('../../utils/design');
const routes = require('../../utils/design-routes');
const navigation = require('../../utils/main-navigation');
const { headerMetrics, selectTab } = require('../../utils/layout');
// 横幅视频的播放/暂停与声音开关（两个专区共用一套，见 utils/video-controls.js）
const videoControls = require('../../utils/video-controls');

/**
 * 易货专区（会员端）—— 版式 1:1 复刻「好物优选」pages/discover：
 * 蓝底自定义搜索头 → 商城头条 → 双推广图 → 嘉年华 → 主题 banner →
 * sticky 分类栏 → 双列商品瀑布流 → 空态。
 *
 * 只有两处语义差异：
 *   1. 搜索框占位文案是「搜索易货商品」，分类来自易货商品自身类目；
 *   2. 价格行是「市场价（划线）/ 券价（红字券 X）」，结算只走抵扣券
 *      （收银台只给「抵扣券支付」一项，见 backend/consumption-checkout.mjs）。
 */
Page({
  ...videoControls,
  data: {
    ...videoControls.data,
    title: '易货专区',
    statusBarHeight: 24,
    navigationHeight: 44,
    headerHeight: 120,
    keyword: '',
    connectionError: '',
    categories: ['推荐'],
    suggestions: [],
    showSuggest: false,
    resultCount: 0,
    selectedCategory: '推荐',
    columns: [[], []],
    // 首次数据是否已回来。没有这个标志时，空态会在请求还没返回的那几秒抢跑，
    // 用户看到的是「该分类暂无易货商品 + 查看推荐好物」，其实商品一直在。
    loaded: false,
    lobsterBanner: '',
    // 首屏装修：后台「易货专区装修」配的横幅（图/视频）与左右两个爆款位
    banner: {},
    promo: [],
    // 按服务端位次分派的左右两格，模板不再靠 index 猜左右
    promoLeft: null, promoRight: null,
    electronic: '0.00'
  },

  onLoad() {
    design.init(this, '易货专区');
    const metrics = headerMetrics();
    const width = (typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo().windowWidth : 0) || 375;
    this.setData({
      ...metrics,
      headerHeight: metrics.statusBarHeight + metrics.navigationHeight + width * 20 / 750,
      lobsterBanner: api.image('/assets/discover-lobster-banner.png')
    });
    this.remoteProducts = [];
    this.inited = true;
    this.load();
  },

  onShow() {
    if (!this.inited) return;
    selectTab(this, 3);
    this.load();
  },

  // 切走 tab 时收起横幅控件并清定时器，回来是干净的默认隐藏状态
  onHide() { this.hideBannerControls(); },
  onUnload() { this.clearBannerTimer(); },

  onPullDownRefresh() {
    this.load().finally(() => {
      if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh();
    });
  },

  load() {
    // 游客可浏览：易货商品、券价、库存都是公开数据，走 shop 公开接口。
    // 会员余额只在已登录时补充（silent 不拉登录页），未登录保持 0.00。
    // 审核口径：先让用户体验浏览，再在结算等需要身份的动作处才引导授权。
    const home = api.request('shop/barter/home');
    const profile = api.request('member/profile', 'GET', undefined, true, { silent: true }).catch(() => null);
    return Promise.all([home, profile]).then(result => {
      const data = result[0] || {};
      const profile = result[1];
      const balances = (profile && profile.balances) || [];
      const electronic = balances.filter(row => row.id === 'electronic').map(row => row.value)[0] || '0.00';
      const categories = ['推荐', ...(data.categories || []).filter(item => item && item !== '推荐')];
      // 首屏装修：横幅（图片/视频）+ 左右两个爆款位，口径与好物优选一致（服务端算好直接下发）。
      // 价格单位是券，不是人民币，所以卡片上用「券 X」渲染，不做 ¥ 换算。
      const decor = data.decor || {};
      // 旧版本包 / 旧编译缓存里可能还没有 api.video，直接调会让整页抛错、商品列表被清空
      // （现场就是顶部一行 "api.video is not a function"）。这里做降级：拿不到视频地址就退回封面图，
      // 横幅变静态图但页面照常可用——宁可少播一段视频，不能把整页打崩。
      const raw = decor.banner || null;
      const videoOk = raw && raw.type === 'video' && typeof api.video === 'function';
      const banner = raw ? {
        type: videoOk ? 'video' : 'image',
        src: videoOk ? api.video(raw.src) : api.image(raw.poster || ''),
        poster: raw.poster ? api.image(raw.poster) : ''
      } : {};
      const promo = (decor.promo && Array.isArray(decor.promo.items) ? decor.promo.items : []).slice(0, 2).map(item => ({
        id: item.id,
        name: item.name,
        image: api.image(item.image, api.listImageWidth, 'webp'),
        couponPrice: item.price || '',
        retailPrice: item.retailPrice || '',
        slot: item.slot || '',
        slotMode: item.slotMode || ''
      }));
      // 左右两格按服务端给的位次分派（好物优选同一口径）：
      // 只配了右位、左位又没有成交可补时，右位商品会成数组里唯一一项，
      // 按 index 渲染就跑到左边「易货优选 / 每日推荐」去了。
      const positioned = promo.some(item => item.slot === 'A' || item.slot === 'B');
      const promoLeft = positioned ? promo.find(item => item.slot === 'A') || null : promo[0] || null;
      const promoRight = positioned ? promo.find(item => item.slot === 'B') || null : promo[1] || null;
      this.remoteProducts = (data.products || []).map(row => ({
        id: row.id,
        name: row.name,
        // 列表图统一要 webp 变体：同一张 500px 图从 42.6KB 降到 27.6KB（约省 35%），
        // 141 张的整页流量从约 6MB 降到约 3.9MB。服务端按需转码、CDN 长缓存。
        image: api.image(row.image, api.listImageWidth, 'webp'),
        merchantName: row.merchantName || '',
        category: row.category || '',
        stock: Number(row.stock) || 0,
        imageHeight: Number(row.imageHeight) || 348,
        priceText: Number(row.price || 0).toFixed(2),
        retailText: Number(row.retailPriceYuan || 0) > 0 ? row.retailPriceYuan : ''
      }));
      this.setData({
        electronic,
        categories,
        banner,
        promo,
        promoLeft,
        promoRight,
        loaded: true,
        connectionError: data.enabled ? '' : (data.notice || '易货专区暂未开放')
      });
      this.updateColumns();
    }).catch(error => {
      const code = String((error && error.code) || '');
      this.remoteProducts = [];
      this.setData({
        columns: [[], []],
        loaded: true,
        connectionError: /LOGIN_REQUIRED/.test(code) ? '登录后才能查看易货专区' : String((error && error.message) || '加载失败，请下拉刷新')
      });
    });
  },

  updateColumns() {
    const q = this.data.keyword.trim().toLowerCase();
    const products = (this.remoteProducts || []).filter(p =>
      (this.data.selectedCategory === '推荐' || p.category === this.data.selectedCategory) &&
      (!q || (p.name + ' ' + (p.category || '')).toLowerCase().includes(q)));
    this.setData({
      resultCount: q ? products.length : 0,
      columns: [products.filter((_, i) => i % 2 === 0), products.filter((_, i) => i % 2 === 1)]
    });
  },

  // 搜索引擎：一次匹配商品名与分类，输入即出联想，回车/点搜索收起联想看全部结果。
  matchProducts(keyword) {
    const q = String(keyword || '').trim().toLowerCase();
    if (!q) return [];
    return (this.remoteProducts || []).filter(p =>
      (p.name + ' ' + (p.category || '')).toLowerCase().includes(q));
  },

  onKeywordInput(event) {
    const keyword = event.detail.value;
    this.setData({ keyword });
    this.setData({ suggestions: this.matchProducts(keyword).slice(0, 6), showSuggest: Boolean(keyword.trim()) });
    this.updateColumns();
  },

  onSearchFocus() {
    if (this.data.keyword.trim()) this.setData({ showSuggest: true });
  },

  onSearch() {
    const keyword = this.data.keyword.trim();
    this.setData({ keyword, showSuggest: false });
    if (typeof wx.hideKeyboard === 'function') wx.hideKeyboard();
    this.updateColumns();
  },

  onClearKeyword() {
    this.setData({ keyword: '', suggestions: [], showSuggest: false });
    this.updateColumns();
  },

  onSuggestion(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({ showSuggest: false });
    if (!id) return;
    routes.open('/pages/barter-detail/index?id=' + encodeURIComponent(id));
  },

  onFeatured() { this.onResetCategory(); },

  onPromo(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    routes.open('/pages/barter-detail/index?id=' + encodeURIComponent(id));
  },

  onCategory(event) {
    const selectedCategory = event.currentTarget.dataset.category;
    if (!this.data.categories.includes(selectedCategory)) return;
    this.setData({ selectedCategory, columns: [[], []] });
    this.updateColumns();
  },

  onResetCategory() {
    this.setData({ selectedCategory: '推荐', keyword: '', suggestions: [], showSuggest: false });
    this.updateColumns();
  },

  onOrders() { routes.open('/pages/orders/index'); },

  onDetail(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    routes.open('/pages/barter-detail/index?id=' + encodeURIComponent(id));
  },

  switchTab: navigation.switchTab,

  onShareAppMessage() {
    return { title: '渔洲易选商城 · 易货专区', path: '/pages/barter/index' };
  }
});
