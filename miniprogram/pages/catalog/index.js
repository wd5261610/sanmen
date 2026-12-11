const api = require('../../utils/api');
const d = require('../../utils/design');
const routes = require('../../utils/design-routes');
const manifest = require('../../data/design-manifest');
Page({
  data: { title: '自营专区', special: false, keyword: '', products: [], allProducts: [], regions: [], region: '', sort: 'default', priceDescending: false, error: '', loading: false, page: 0, hasMore: false, total: 0, inStock: false },
  onLoad(options) { const special = options.category === 'gifts'; d.init(this, special ? '特惠套餐' : '自营专区'); this.setData({ special, title: special ? '特惠套餐' : '自营专区', keyword: options.q || '' }); this.loadRemote(); },
  onBack: d.back,
  onShow() { if (this.loadedOnce) this.loadRemote(); },
  loadRemote(append = false) {
    if (!api.enabled()) return;
    if (append && (this.data.loading || !this.data.hasMore)) return;
    const revision = this.listRevision = (this.listRevision || 0) + 1;
    const page = append ? this.data.page + 1 : 1;
    this.setData({ loading: true, error: '' });
    return api.request('shop/products?' + api.query({ category: this.data.special ? 'gifts' : 'savings', q: this.data.keyword.trim(), region: this.data.special ? '' : this.data.region, limit: 20, page, sort: this.data.sort, descending: this.data.priceDescending ? 1 : 0, inStock: this.data.inStock ? 1 : '' })).then(data => {
      if (revision !== this.listRevision) return;
      const rows = (this.data.special ? manifest.selectSpecialProducts(data.rows) : manifest.selectSavingsProducts(data.rows)).map(api.product);
      this.loadedOnce = true;
      // 地区栏由后台「类目管理」驱动：新增一条特产地区，这里就自动多一个按钮。
      // 切地区不重置已选状态；后台把某个地区停用后，已选中的它也会回落到「全部」。
      const regions = data.regions || [];
      const region = regions.some(item => item.id === this.data.region) ? this.data.region : '';
      this.setData({ allProducts: append ? this.data.allProducts.concat(rows) : rows, regions, region, page, total: data.total, hasMore: page * 20 < data.total }); this.updateProducts();
    }).catch(error => { if (revision === this.listRevision) this.setData({ error: error.message }); }).finally(() => { if (revision === this.listRevision) this.setData({ loading: false }); });
  },
  onReachBottom() { this.loadRemote(true); },
  onLoadMore() { this.loadRemote(true); },
  updateProducts() {
    const q = this.data.keyword.trim().toLowerCase();
    const products = this.data.allProducts.filter(p => !q || (p.name + ' ' + (p.description || '')).toLowerCase().includes(q));
    if (this.data.sort === 'price') products.sort((a, b) => (Number(a.memberPrice) - Number(b.memberPrice)) * (this.data.priceDescending ? -1 : 1));
    if (this.data.sort === 'sales') products.sort((a, b) => (b.sales || 0) - (a.sales || 0));
    if (this.data.sort === 'new') products.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    this.setData({ products });
  },
  onKeywordInput(e) { this.setData({ keyword: e.detail.value }); this.updateProducts(); },
  onSearch() { this.loadRemote(); },
  onRegion(e) {
    const region = String(e.currentTarget.dataset.id || '');
    if (region === this.data.region) return;
    this.setData({ region });
    this.loadRemote();
  },
  onSort(e) { const sort = e.currentTarget.dataset.id; this.setData({ sort, priceDescending: sort === 'price' && this.data.sort === 'price' ? !this.data.priceDescending : false }); this.updateProducts(); this.loadRemote(); },
  onFilter() { wx.showActionSheet({ itemList: ['全部商品', '仅看有货商品'], success: r => { this.setData({ inStock: r.tapIndex === 1 }); this.loadRemote(); } }); },
  onRetry() { this.loadRemote(); },
  onProduct(e) { routes.product(e.currentTarget.dataset.id, this.data.special ? 'gifts' : 'savings'); }
});
