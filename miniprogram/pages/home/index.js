const { headerMetrics, selectTab } = require('../../utils/layout');
const { orderHomeProducts } = require('../../data/home-products');
const api = require('../../utils/api');
const recovery = require('../../utils/read-recovery');
const routes = require('../../utils/design-routes');
const manifest = require('../../data/design-manifest');
const defaultCategoryImages = {
  savings: '/assets/savings-card.png', gifts: '/assets/gift-card.png',
  bestsellers: '/assets/bestsellers-card.png', benefits: '/assets/benefits-card.png',
  group: '/assets/group-card.png', frozen: '/assets/frozen-card.png'
};

Page({
  data: { keyword: '', statusBarHeight: 24, navigationHeight: 44, bannerIndex: 1, homeProducts: [], homeLoading: true, homeLoaded: false, banners: [], defaultBanner: api.image('/assets/seafood-banner.png'), categoryMap: {}, extraCategories: [], backendConnected: false, announcementTitle: '暂无公告', connectionError: '' },
  onLoad() { this.setData(headerMetrics()); },
  onShow() {
    selectTab(this, 0);
    recovery.start(this, this.loadHome);
    this.loadHome();
  },
  onHide() { recovery.stop(this); },
  onUnload() { recovery.stop(this); },
  loadHome() {
    if (this.homeRequest) return this.homeRequest;
    recovery.cancel(this);
    if (!api.enabled()) { this.setData({ homeLoading: false, homeLoaded: false, homeProducts: [], connectionError: '商城服务暂不可用，请重新打开小程序' }); return; }
    this.setData({ homeLoading: true, homeLoaded: false, connectionError: '' });
    const pending = api.request('shop/home').then(data => {
      recovery.succeeded(this);
      const categories = data.categories.filter(c => manifest.categoryIds.includes(c.id)).map(c => ({ ...c, image: api.image(c.image), customArtwork: Boolean(c.image && c.image !== defaultCategoryImages[c.id]) }));
      this.setData({ homeProducts: orderHomeProducts(data.products.map(api.product)), banners: data.banners.map(b => ({ ...b, image: api.image(b.image) })), defaultBanner: api.image('/assets/seafood-banner.png'), categoryMap: categories.reduce((map, c) => { map[c.id] = c; return map; }, {}), extraCategories: categories.filter(c => !['savings', 'gifts', 'bestsellers', 'benefits', 'group', 'frozen'].includes(c.id)), backendConnected: true, homeLoaded: true, announcementTitle: data.announcement ? data.announcement.name : '暂无公告', connectionError: '' });
    }).catch(error => { this.setData({ homeProducts: [], homeLoaded: false, backendConnected: false, connectionError: error.message }); recovery.failed(this, this.loadHome, error); })
      .finally(() => { this.homeRequest = null; this.setData({ homeLoading: false }); });
    this.homeRequest = pending;
    return pending;
  },
  onRetryHome() { this.loadHome(); },
  onKeywordInput(event) { this.setData({ keyword: event.detail.value }); },
  onSearch() {
    const keyword = this.data.keyword.trim();
    routes.open('/pages/catalog/index?category=savings' + (keyword ? '&q=' + encodeURIComponent(keyword) : ''));
  },
  onAnnouncement() { routes.open('/pages/announcement/index?scope=home'); },
  onCategory(event) {
    if (event.currentTarget.dataset.category === 'bestsellers') routes.open('/pages/offline/index');
    else if (event.currentTarget.dataset.category === 'benefits') routes.open('/pages/discover/index', true);
    else if (event.currentTarget.dataset.category === 'group') routes.open('/pages/group-join/index');
    else if (event.currentTarget.dataset.category === 'frozen') routes.open('/pages/barter/index');
    else routes.open('/pages/catalog/index?category=' + encodeURIComponent(event.currentTarget.dataset.category));
  },
  onBanner() { routes.unavailable(); },
  onBannerSelect(event) { this.setData({ bannerIndex: Number(event.currentTarget.dataset.index) }); },
  onStores() { routes.open('/pages/offline/index'); },
  onProduct(event) { const id = event.currentTarget.dataset.id, product = this.data.homeProducts.find(item => item.id === id); routes.product(id, ['savings', 'gifts'].includes(product?.purchaseArea) ? product.purchaseArea : ''); },
  onShareAppMessage() { return { title: '渔洲易选商城 · 绿色海鲜', path: '/pages/home/index' }; }
});
