const api = require('../../utils/api');
const d = require('../../utils/design');
const routes = require('../../utils/design-routes');
const manifest = require('../../data/design-manifest');
function accountAmount(value) { const parts = Number(value).toFixed(4).split('.'); return parts[0] + '.' + parts[1].replace(/0+$/, '').padEnd(2, '0'); }
Page({
  data: { product: null, reviews: [], recommendations: [], error: '', loading: false, keyword: '', anchor: 'main', showTabs: false, specs: [{ name: '龙头鱼酥', weight: '175g' }, { name: '带鱼酥', weight: '100g' }, { name: '小银鱼', weight: '150g' }, { name: '鳕鱼片', weight: '100g' }, { name: '小黄花鱼', weight: '150g' }], tabs: [{ id: 'main', name: '主图' }, { id: 'reviews', name: '评价' }, { id: 'details', name: '详情' }, { id: 'recommendations', name: '推荐' }] },
  onLoad(options) { const dynamicSpecial = !manifest.detailIds.includes(options.id) && manifest.dynamicSpecialId(options.id, options.area), dynamicConsumption = !manifest.detailIds.includes(options.id) && manifest.dynamicConsumptionId(options.id, options.area), dynamicDiscover = !manifest.detailIds.includes(options.id) && manifest.dynamicDiscoverId(options.id, options.area), partner = options.id === 'gift-partner' || dynamicSpecial, discover = manifest.discoverIds.includes(options.id) || dynamicDiscover; d.init(this, partner ? '特惠套餐' : discover ? '好物优选商品' : '自营专区商品'); if (!manifest.detailIds.includes(options.id) && !dynamicConsumption && !dynamicSpecial && !dynamicDiscover) { this.setData({ error: '该商品详情页尚未设计' }); return; } this.validProduct = true; this.productId = options.id; this.setData({ partner, discover, dynamicConsumption, dynamicDiscover, dynamicSpecial, dynamicDetails: dynamicConsumption || dynamicSpecial || dynamicDiscover, heroIndex: 0, showSpecs: false, showParameters: false, quantity: 1, selectedSku: '', skuName: '常规', simpleDescription: options.id !== 'gift-2000', tabs: partner || discover || dynamicConsumption ? this.data.tabs.filter(t => t.id !== 'recommendations') : this.data.tabs }); this.loadProduct(); },
  onBack: d.back,
  loadProduct() {
    if (!api.enabled()) return;
    this.setData({ loading: true, error: '' });
    return Promise.all([api.request('shop/products/' + this.productId), api.request('shop/reviews/' + this.productId), api.request(this.data.discover ? 'shop/discover' : 'shop/home')]).then(([product, reviews, home]) => {
      if (this.data.dynamicConsumption && product.purchaseArea !== 'savings') throw Error('该商品未加入自营专区');
      if (this.data.dynamicSpecial && product.purchaseArea !== 'gifts') throw Error('该商品未加入特惠套餐专区');
      if (this.data.dynamicDiscover && product.purchaseArea !== 'benefits') throw Error('该商品未加入好物优选专区');
      const reviewCounts = { good: reviews.filter(r => Number(r.score) >= 4).length, medium: reviews.filter(r => Number(r.score) === 3).length, bad: reviews.filter(r => Number(r.score) < 3).length, images: reviews.filter(r => r.images && r.images.length).length };
      const skus = product.skus || [], selected = skus.find(s => s.id === this.data.selectedSku) || skus[0];
      const rule = product.paymentRule || {}, cashPayment = !this.data.discover || rule.provider === 'wechat';
      // 商品未定价（memberPrice 为空）时后端算不出付款预览。此前这里直接 throw，
      // 整页只剩一句「付款金额预览缺失」，审核判为页面报错/白屏。
      // 现在降级：purchasable=false，价格位显示「价格待配置」，其余资料照常展示。
      const previewMissing = this.data.discover && cashPayment && (skus.length ? skus : [product]).some(item => !item.paymentPreview);
      const purchasable = !previewMissing && product.status === 'normal' && Number.isFinite(Number(product.memberPrice)) && Number(product.memberPrice) > 0;
      // 共用图集只算一次：规格主图是「插在第一位」，切规格时不用重新取图片地址
      this.mainImages = (product.mainImages?.length ? product.mainImages : [product.image]).map(url => api.image(url, api.detailImageWidth));
      // 规格图集：sku.image 是大图，sku.detailImages 是「选中这一档时详情区整块替换」的图。
      // 没配详情图的规格回退到商品详情图，避免详情区出现空白。
      const view = api.product(product);
      this.baseDetailImages = view.detailImages;
      const skuDetail = ((view.skus || []).find(s => selected && s.id === selected.id) || {}).detailImages || [];
      this.setData({ yellowfishImage: api.image('/assets/detail-yellowfish.png'), soyImage: api.image('/assets/detail-soy-visible.png'), product: { ...view, hero: api.image(product.image, api.detailImageWidth), detailImages: skuDetail.length ? skuDetail : view.detailImages }, heroImages: this.heroImagesFor(selected), heroIndex: 0, specificationNames: skus.map(s => s.name).join('、') || '常规', purchasable, electronicPercent: product.paymentRule ? product.paymentRule.electronicPercent : 50, walletPercent: rule.walletPercent || 0, cashPercent: rule.cashPercent || 0, cashPayment, remainderName: '现金', deductionLabel: this.data.partner || this.data.dynamicSpecial ? '消费券' : '抵扣券', packagePayNote: this.data.partner || this.data.dynamicSpecial ? '消费券全额抵扣：账户有多少先抵多少，不足部分用现金补足' : '', selectedSku: selected ? selected.id : '', skuName: selected ? selected.name : '常规', reviews, reviewCounts, positiveRate: reviews.length ? Math.round(reviewCounts.good / reviews.length * 100) : 0, recommendations: this.data.dynamicDetails ? [] : manifest.selectProducts(home.products, this.data.discover ? manifest.discoverIds.filter(id => id !== product.id) : home.products.filter(item => item.id !== product.id).slice(0, 3)).map(api.product) });
    }).catch(error => this.setData({ product: null, error: error.message })).finally(() => this.setData({ loading: false }));
  },
  onRetry() { if (this.validProduct) this.loadProduct(); else routes.unavailable(); },
  // 选了规格就把该规格的主图组排到第一屏；一档有多张时整组替换，坑位不混入别的型号
  heroImagesFor(sku) {
    const own = (sku && Array.isArray(sku.mainImages) ? sku.mainImages : []).filter(Boolean).map(url => api.image(url, api.detailImageWidth));
    if (own.length) return own;
    const base = this.mainImages || [], shot = sku && (sku.heroImage || sku.image) ? api.image(sku.heroImage || sku.image, api.detailImageWidth) : '';
    return shot ? [shot].concat(base.filter(url => url !== shot)) : base;
  },
  onPageScroll(e) { const showTabs = e.scrollTop > 100; if (showTabs !== this.data.showTabs) this.setData({ showTabs }); },
  onAnchor(e) {
    const anchor = e.currentTarget.dataset.id;
    if (!this.data.tabs.some(t => t.id === anchor)) return;
    const offsetTop = -(this.data.statusBarHeight + this.data.navigationHeight + 68 * wx.getWindowInfo().windowWidth / 750);
    this.setData({ anchor, showTabs: anchor !== 'main' }, () => wx.pageScrollTo(anchor === 'main' ? { scrollTop: 0, duration: 200 } : { selector: '#detail-' + anchor, offsetTop, duration: 200 }));
  },
  onKeywordInput(e) { this.setData({ keyword: e.detail.value }); },
  onSearch() { if (this.data.discover) { routes.open('/pages/discover/index', true); return; } routes.open('/pages/catalog/index?category=' + (this.data.partner ? 'gifts' : 'savings') + '&q=' + encodeURIComponent(this.data.keyword.trim())); },
  onShare() { wx.showToast({ title: '点击右上角分享给好友', icon: 'none' }); },
  onSupport() { routes.open('/pages/member-center/index?view=support'); },
  onStore() { if (this.data.discover) { routes.open('/pages/discover/index', true); return; } routes.open('/pages/catalog/index?category=' + (this.data.partner ? 'gifts' : 'savings')); },
  onBuy() {
    if (!this.data.partner || this.data.dynamicSpecial) { this.onOpenSpecs(); return; }
    const product = this.data.product;
    if (!product || !product.memberPrice || !Number.isFinite(Number(product.memberPrice)) || Number(product.memberPrice) <= 0) { wx.showToast({ title: '请先读取有效商品价格', icon: 'none' }); return; }
    routes.open('/pages/checkout/index?' + api.query({ id: this.productId, quantity: 1, skuId: this.data.selectedSku || '' }));
  },
  onOpenSpecs() {
    if (this.data.partner && !this.data.dynamicSpecial) { this.onBuy(); return; }
    const p = this.data.product;
    if (!p || p.status !== 'normal' || !this.data.purchasable) return;
    const skus = p.skus || [], sku = skus.find(s => s.id === this.data.selectedSku) || skus[0];
    this.setData({ showSpecs: true, ...this.skuValues(sku), quantity: 1 });
  },
  skuValues(sku) {
    const p = this.data.product, price = Math.round(Number(sku ? sku.price : p.memberPrice) * 100), cashCents = Math.round(price * this.data.cashPercent / 100);
    // 运费只有后端算得准：按区、按重量档，易货还要 1 元折 3 券。
    // 这里只取后端给出的「配送价 − 自提价」差额，别再拿 firstFreight（人民币）自己乘——
    // 易货商品直接用它会把 10.5 券算成 3.5 券，页面价比结算页低 7 券。
    const basePrice = Math.round(Number(p.memberPrice || 0) * 100);
    const deliveryBase = Math.round(Number(p.deliveryFromPrice || p.memberPrice || 0) * 100);
    const freightCents = Math.max(0, deliveryBase - basePrice);
    const preview = this.data.discover && this.data.cashPayment ? (sku || p).paymentPreview : null;
    // 会员余额（钱包）已全面停用：余款一律按现金展示与计算，不再保留历史余额分支。
    return { selectedSku: sku ? sku.id : '', skuName: sku ? sku.name : '常规', skuPrice: (price / 100).toFixed(2), skuDeliveryPrice: ((price + freightCents) / 100).toFixed(2), skuDeduction: preview ? preview.electronic : accountAmount((price - cashCents) / 100), skuWallet: preview ? preview.cash : accountAmount(cashCents / 100), skuImage: sku ? api.image(sku.image || p.image) : p.image, skuStock: sku ? sku.stock : p.stock };
  },
  // 选规格：大图排到第一屏，产品详情区的图也整块换成这一档的（没配则回退商品详情图）
  onSelectSku(e) { const sku = (this.data.product.skus || []).find(s => s.id === e.currentTarget.dataset.id); if (!sku) return; const detail = sku.detailImages && sku.detailImages.length ? sku.detailImages : (this.baseDetailImages || []); this.setData({ ...this.skuValues(sku), quantity: 1, heroImages: this.heroImagesFor(sku), heroIndex: 0, 'product.detailImages': detail }); },
  onQuantity(e) { const n = this.data.quantity + Number(e.currentTarget.dataset.delta); if (Number.isInteger(n) && n >= 1 && n <= Math.min(999, this.data.skuStock)) this.setData({ quantity: n }); },
  onHeroChange(e) { this.setData({ heroIndex: Number(e.detail.current) || 0 }); },
  onCloseSpecs() { this.setData({ showSpecs: false }); },
  onSpecsDone() { if (this.data.skuStock < this.data.quantity) { d.notice('库存不足', '请重新选择规格'); return; } this.setData({ showSpecs: false }); routes.open('/pages/checkout/index?' + api.query({ id: this.productId, quantity: this.data.quantity, skuId: this.data.selectedSku, area: this.data.dynamicSpecial ? 'gifts' : this.data.dynamicDiscover ? 'benefits' : this.data.dynamicConsumption ? 'savings' : '' })); },
  noop() {},
  onParameters() { if (!this.data.partner || this.data.dynamicSpecial) this.setData({ showParameters: true }); else routes.unavailable(); },
  onCloseParameters() { this.setData({ showParameters: false }); },
  onMenu: routes.unavailable,
  onProduct(e) { routes.product(e.currentTarget.dataset.id); },
  onShareAppMessage() { return { title: this.data.product ? this.data.product.name : '渔洲易选商城', path: '/pages/product/index?id=' + (this.productId || 'gift-2000') + (this.data.dynamicSpecial ? '&area=gifts' : this.data.dynamicDiscover ? '&area=benefits' : this.data.dynamicConsumption ? '&area=savings' : '') }; }
});
