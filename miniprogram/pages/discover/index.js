const { headerMetrics, selectTab } = require('../../utils/layout');
const { discoverCategories } = require('../../data/discover-products');
// 后台配了「好物优选」类目就按后台来：只做去重和「推荐」置顶，不再用内置名单过滤，
// 否则后台新增或改名的类目会被悄悄漏掉；后台一个都没配时才退回内置默认，分类栏不会只剩一个「推荐」。
const categoryList = (list) => {
  const merged = ['推荐'];
  for (const raw of Array.isArray(list) ? list : []) {
    const name = String(raw || '').trim();
    if (name && !merged.includes(name)) merged.push(name);
  }
  return merged.length > 1 ? merged : discoverCategories.slice();
};
const api = require('../../utils/api');
const routes = require('../../utils/design-routes');
const manifest = require('../../data/design-manifest');
// 横幅视频的播放/暂停与声音开关（两个专区共用一套，见 utils/video-controls.js）
const videoControls = require('../../utils/video-controls');

// 每页条数：卡片主图要逐张下载到本地，一次 20 张是手机端比较稳的量。
const PAGE_SIZE = 20;
// 一路滚到底的兜底上限。商品真的过千时，靠分类或搜索缩小范围比无限往下翻更实际；
// 而且小程序 setData 单次数据上限 1MB，攒太多同样会失败。
const MAX_LOADED = 200;

Page({
  ...videoControls,
  data: {
    ...videoControls.data,
    keyword: '', connectionError: '', lobsterBanner: '', statusBarHeight: 24, navigationHeight: 44, headerHeight: 120,
    categories: discoverCategories, selectedCategory: '推荐', columns: [[], []], announcementTitle: '暂无公告',
    // 后台「好物优选装修」下发的首屏装饰：横幅（图片/视频）与左右两个爆款位。
    // promoLeft / promoRight 按服务端给的位次分派，模板不再靠 index 猜左右。
    banner: {}, promo: [], promoLeft: null, promoRight: null,
    loading: false, noMore: false, total: 0, capped: false
  },
  onLoad() {
    const metrics = headerMetrics();
    const width = wx.getWindowInfo().windowWidth || 375;
    this.products = [];
    this.page = 1;
    this.loading = false;
    this.noMore = false;
    this.setData({ ...metrics, headerHeight: metrics.statusBarHeight + metrics.navigationHeight + width * 86 / 750 });
  },
  onShow() {
    selectTab(this, 1);
    // 从商品详情返回时保留原列表和滚动位置，不要每次回到顶部重新加载；
    // 但首屏装修必须跟着刷新——后台换了爆款位，会员切回 tab 不能还显示第一次那件
    // （2026-12-11：右位换成洗沐全家桶，会员端一直停在旧毛巾）。
    if (!this.products || !this.products.length) this.reload();
    else this.refreshDecor();
  },
  /**
   * 首屏装修（横幅 + 左右两个爆款位）落到页面。
   *
   * 抽成独立方法是因为它有两个来源：首次加载跟着列表一起下来；
   * 之后每次切回页面再从轻量接口单独刷一次（见 refreshDecor）。
   */
  applyDecor(decor) {
    // 旧版本包 / 旧编译缓存里可能还没有 api.video，直接调会让整页抛错、商品列表被清空
    // （现场就是顶部一行 "api.video is not a function"）。这里做降级：拿不到视频地址就退回封面图，
    // 横幅变静态图但页面照常可用——宁可少播一段视频，不能把整页打崩。
    const raw = (decor && decor.banner) || null;
    const videoOk = raw && raw.type === 'video' && typeof api.video === 'function';
    const banner = raw ? {
      type: videoOk ? 'video' : 'image',
      // 视频走 API 域名（downloadFile 合法域名里只登记了 api），图片仍走缩图/CDN
      src: videoOk ? api.video(raw.src) : api.image(raw.poster || ''),
      poster: raw.poster ? api.image(raw.poster) : ''
    } : null;
    const items = decor && decor.promo && Array.isArray(decor.promo.items) ? decor.promo.items : [];
    const promo = items.slice(0, 2).map(api.product);
    // 左右两格按**服务端给的位次**分派，不能按数组下标：
    // 只配了右位、左位又没有销量可补时，右位商品会是数组里唯一一项，
    // 按 index 渲染就跑到左边「渔洲易选 / 每日推荐」去了。
    // 老版本后端不带 slot 时退回下标口径。
    const positioned = promo.some(item => item.slot === 'A' || item.slot === 'B');
    const left = positioned ? promo.find(item => item.slot === 'A') || null : promo[0] || null;
    const right = positioned ? promo.find(item => item.slot === 'B') || null : promo[1] || null;
    this.setData({ banner: banner || this.data.banner, promo, promoLeft: left, promoRight: right });
  },
  /**
   * 单独刷装修。10 秒内重复切 tab 不重复请求；失败静默（拉不到就沿用上一次，不影响列表）。
   */
  refreshDecor() {
    if (!api.enabled()) return;
    const now = Date.now();
    if (this.decorAt && now - this.decorAt < 10000) return;
    this.decorAt = now;
    api.request('shop/decor').then(decor => { if (decor) this.applyDecor(decor); }).catch(() => {});
  },
  // 离开页面时把横幅控件收起并清掉定时器，回来时是干净的默认隐藏状态
  onHide() { this.hideBannerControls(); },
  onUnload() { this.clearBannerTimer(); },
  onReachBottom() { this.fetchNext(); },
  onPullDownRefresh() { this.reload(() => wx.stopPullDownRefresh()); },
  reload(done) {
    this.products = [];
    this.page = 1;
    this.noMore = false;
    this.setData({ columns: [[], []], noMore: false, capped: false, total: 0 });
    this.fetchNext(done);
  },
  /**
   * 分页拉取。
   *
   * 好物优选接入供应链货盘后商品过千，整包里还带描述、规格这些详情字段，一次 2MB 左右。
   * 小程序 setData 单次上限 1MB，整包塞进去必然失败，页面就停在上一屏旧数据上
   * （2026-12-04 用户看到「还是只有 5 件」就是这个原因）。所以分类和关键词都交给服务端过滤，按页取。
   */
  fetchNext(done) {
    if (!api.enabled()) { if (done) done(); return; }
    if (this.loading || this.noMore) { if (done) done(); return; }
    if (this.products.length >= MAX_LOADED) { this.noMore = true; this.setData({ noMore: true, capped: true }); if (done) done(); return; }
    this.loading = true;
    this.setData({ loading: true });
    const params = { page: this.page, limit: PAGE_SIZE };
    if (this.data.selectedCategory !== '推荐') params.category = this.data.selectedCategory;
    const keyword = this.data.keyword.trim();
    if (keyword) params.q = keyword;
    api.request('shop/discover', 'GET', params).then(data => {
      const rows = manifest.selectDiscoverProducts(data.products || []).map(api.product);
      this.products = this.products.concat(rows);
      this.page += 1;
      this.noMore = data.hasMore === false;
      this.loading = false;
      this.applyDecor(data.decor || {});
      this.setData({
        lobsterBanner: api.image('/assets/discover-lobster-banner.png'),
        categories: categoryList(data.categories),
        announcementTitle: data.announcement ? data.announcement.name : '暂无公告',
        connectionError: '',
        loading: false,
        noMore: this.noMore,
        total: typeof data.total === 'number' ? data.total : this.products.length
      });
      this.updateColumns();
      if (done) done();
    }).catch(error => {
      this.loading = false;
      this.setData({ loading: false, columns: [[], []], connectionError: error.message });
      if (done) done();
    });
  },
  updateColumns() {
    if (!this.products) return;
    const products = this.products;
    this.setData({ columns: [products.filter((_, i) => i % 2 === 0), products.filter((_, i) => i % 2 === 1)] });
  },
  onKeywordInput(event) { this.setData({ keyword: event.detail.value }); },
  onSearch() {
    this.setData({ keyword: this.data.keyword.trim() });
    this.reload();
  },
  onAnnouncement() { routes.open('/pages/announcement/index?scope=discover'); },
  // 爆款位：整张卡片点进对应商品详情（与列表卡片同一套路由）
  onPromo(event) { routes.product(event.currentTarget.dataset.id, 'benefits'); },
  onFeatured() { routes.unavailable(); },
  onPopular() { routes.open('/pages/catalog/index?category=savings'); },
  onSeafood() { routes.unavailable(); },
  onCategory(event) {
    const selectedCategory = event.currentTarget.dataset.category;
    if (!this.data.categories.includes(selectedCategory)) return;
    if (selectedCategory === this.data.selectedCategory) return;
    this.setData({ selectedCategory });
    this.reload();
  },
  onResetCategory() {
    this.setData({ selectedCategory: '推荐' });
    this.reload();
  },
  onProduct(event) { routes.product(event.currentTarget.dataset.id, 'benefits'); },
  onShareAppMessage() { return { title: '渔洲易选商城 · 好物优选', path: '/pages/discover/index' }; }
});
