const api = require('../../utils/api');
const design = require('../../utils/design');
const routes = require('../../utils/design-routes');

/**
 * 易货商品详情（会员端）
 *
 * 版式与「好物优选详情页」（pages/product 的 discover 分支）逐块对齐，
 * 两者共用同一份样式表（@import ../product/index.wxss），
 * 唯一差别是根节点带 .barter-theme —— 它把品牌色变量 --brand 从橙换成蓝。
 *
 * 业务：券标价由平台核价确定，页面不重算金额；下单走 member/orders，
 * 付款走既有收银台（member/orders/{id}/pay），确认收货时服务端完成分账。
 */
Page({
  data: {
    title: '易货专区',
    statusBarHeight: 24,
    navigationHeight: 44,
    loading: true,
    error: '',
    id: '',
    product: null,
    images: [],
    heroIndex: 0,
    specificationNames: '常规',
    soldOut: true,
    recommendations: [],
    skus: [],
    skuId: '',
    skuName: '常规',
    skuPrice: '0.00',
    skuStock: 0,
    skuImage: '',
    quantity: 1,
    // 收货方式：delivery 快递配送 / pickup 到店自提。默认自提，会员主动点「配送」才走快递（2026-12-07 口径）。
    // pickupAllowed=false 时（供应链代发/运营标记仅配送）隐藏自提按钮并回落配送，避免客户选了却被后端拒。
    fulfillment: 'pickup',
    pickupAllowed: true,
    // 自提单必须落到具体门店并留可核实的提货人（与商城结算页同口径，2026-12-08）。
    pickupPoints: [],
    pickupPointId: '',
    pickupPointName: '',
    pickupContactName: '',
    pickupContactPhone: '',
    showSpecs: false,
    showParameters: false,
    busy: false
  },

  onLoad(options) {
    design.init(this, '易货专区');
    this.inited = true;
    this.setData({ id: String((options && options.id) || '') });
    this.load();
    this.loadPickupContext();
  },

  onShow() {
    if (!this.inited) return;
    // 从「新增地址」页回来：只有确实新增了地址才继续下单，避免会员取消后又被弹回地址页。
    if (this.pendingDeliverySubmit) {
      this.pendingDeliverySubmit = false;
      api.request('member/addresses', 'GET', undefined, true)
        .then(rows => { if ((rows || []).length) this.onSpecsDone(); })
        .catch(() => {});
      return;
    }
    if (this.data.product) this.loadRecommendations();
  },

  onPullDownRefresh() {
    this.load().finally(() => {
      if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh();
    });
  },

  load() {
    if (!this.data.id) {
      this.setData({ loading: false, error: '缺少商品编号' });
      return Promise.resolve();
    }
    this.setData({ loading: true, error: '' });
    return api.request('shop/barter/products/' + encodeURIComponent(this.data.id)).then(row => {
      const data = row || {};
      const images = (data.images && data.images.length ? data.images : [data.image].filter(Boolean)).map(url => api.image(url, api.detailImageWidth));
      const skus = (data.skus || []).map(item => ({ id: item.id, name: item.name, price: Number(item.price || 0).toFixed(2), stock: Number(item.stock || 0), image: item.image || '' }));
      const product = {
        id: data.id || this.data.id,
        name: data.name || '',
        image: api.image(data.image || images[0] || '', api.detailImageWidth),
        detailImages: (data.detailImages || []).map(url => api.image(url, api.detailImageWidth)),
        merchantName: data.merchantName || '',
        stock: Number(data.stock || 0),
        priceYuan: data.approvedPriceYuan || '0.00',
        retailYuan: data.retailPriceYuan || '0.00',
        approvedAt: (data.approvedAt || '').slice(0, 10),
        notice: data.notice || '',
        description: data.description || '',
        content: data.content || '',
        skus
      };
      this.setData({ product, images: images.length ? images : [product.image].filter(Boolean), heroIndex: 0,
        specificationNames: skus.map(s => s.name).join('、') || '常规',
        pickupAllowed: !data.pickupDisabled,
        fulfillment: data.pickupDisabled ? 'delivery' : this.data.fulfillment,
        soldOut: product.stock < 1, loading: false, error: '' }, () => this.applySku(skus[0] || null));
    }).catch(error => {
      const code = String((error && error.code) || '');
      if (/LOGIN_REQUIRED/.test(code)) { this.setData({ loading: false, error: '登录后才能查看易货商品' }); return; }
      this.setData({ loading: false, error: error.message || '加载失败，请下拉刷新' });
    });
  },

  // 推荐位与列表页同源：取专区其它商品，缺登录或专区关闭时静默留空。
  loadRecommendations() {
    return api.request('shop/barter/home').then(home => {
      const products = (home && home.products) || [];
      this.setData({ recommendations: products.filter(row => row.id !== this.data.id).slice(0, 3)
        .map(row => ({ id: row.id, name: row.name, image: api.image(row.image, api.listImageWidth), priceYuan: Number(row.priceYuan || row.price || 0).toFixed(2) })) });
    }).catch(() => this.setData({ recommendations: [] }));
  },

  applySku(sku) {
    const product = this.data.product;
    if (!product) return;
    const price = sku ? Number(sku.price) : Number(product.priceYuan);
    this.setData({
      skuId: sku ? sku.id : '',
      skuName: sku ? sku.name : '常规',
      skuPrice: price.toFixed(2),
      skuStock: sku ? sku.stock : product.stock,
      skuImage: sku && sku.image ? api.image(sku.image, 240) : product.image,
      quantity: 1
    });
  },

  onRetry() { this.load(); },
  onHeroChange(e) { this.setData({ heroIndex: Number(e.detail.current) || 0 }); },
  onBack() { design.back(); },
  onShare() { wx.showToast({ title: '点击右上角分享给好友', icon: 'none' }); },
  onSupport() { routes.open('/pages/member-center/index?view=support'); },
  onStore() { routes.open('/pages/barter/index'); },
  onProduct(e) { routes.open('/pages/barter-detail/index?id=' + encodeURIComponent(e.currentTarget.dataset.id)); },
  onOpenSpecs() {
    const product = this.data.product;
    if (!product || this.data.soldOut) return;
    const skus = product.skus || [];
    this.applySku(skus.find(s => s.id === this.data.skuId) || null);
    this.setData({ showSpecs: true });
  },
  onSelectSku(e) {
    const sku = (this.data.product.skus || []).find(s => s.id === e.currentTarget.dataset.id);
    if (!sku) return;
    this.applySku(sku);
  },
  onQuantity(e) {
    const n = this.data.quantity + Number(e.currentTarget.dataset.delta);
    if (Number.isInteger(n) && n >= 1 && n <= Math.min(999, this.data.skuStock)) this.setData({ quantity: n });
  },
  // 自提门店与提货人：货源在总仓/门店才允许自提，具体去哪家由会员自己选。
  // 静默加载——未登录或平台还没配自提点时不影响浏览，等真正下单再提示。
  loadPickupContext() {
    api.request('member/pickup/points', 'GET', undefined, true).then(rows => {
      const list = Array.isArray(rows) ? rows : [];
      const chosen = list.find(p => p.id === this.data.pickupPointId) || list[0];
      this.setData({ pickupPoints: list, pickupPointId: chosen ? chosen.id : '', pickupPointName: chosen ? chosen.name : '' });
    }).catch(() => {});
    // 有默认收货地址就预填提货人，省得手输；没有就留空由会员填。
    api.request('member/addresses', 'GET', undefined, true).then(rows => {
      const list = rows || [];
      const address = list.filter(row => row.isDefault)[0] || list[0];
      if (!address) return;
      this.setData({
        ...(this.data.pickupContactName ? {} : { pickupContactName: address.name || '' }),
        ...(this.data.pickupContactPhone ? {} : { pickupContactPhone: address.phone || '' })
      });
    }).catch(() => {});
  },
  onPickupPoint() {
    const rows = this.data.pickupPoints || [];
    if (!rows.length) { wx.showToast({ title: '暂无可选自提门店', icon: 'none' }); return; }
    wx.showActionSheet({
      itemList: rows.slice(0, 6).map(p => p.name + ' · ' + p.address),
      success: r => {
        const point = rows[r.tapIndex];
        if (point) this.setData({ pickupPointId: point.id, pickupPointName: point.name });
      }
    });
  },
  onPickupContactName(e) { this.setData({ pickupContactName: e.detail.value }); },
  onPickupContactPhone(e) { this.setData({ pickupContactPhone: e.detail.value }); },
  // 收货方式二选一：自提只付券价，配送要加运费（运费按收货地区与重量算，转成券），
  // 弹层里的金额是自提口径，实际配送金额以收银台报价为准。
  onFulfillment(e) {
    const id = e.currentTarget.dataset.fulfill;
    if (id === 'pickup' && !this.data.pickupAllowed) return;
    if (!['delivery', 'pickup'].includes(id) || id === this.data.fulfillment) return;
    this.setData({ fulfillment: id });
  },
  noop() {},
  onCloseSpecs() { this.setData({ showSpecs: false }); },
  onParameters() { this.setData({ showParameters: true }); },
  onCloseParameters() { this.setData({ showParameters: false }); },

  // 专区全部商品只收抵扣券：建单后跳收银台，支付方式只有「抵扣券支付」。
  // 2026-12-02 起支持「快递配送 / 到店自提」二选一：自提单不需要收货地址，
  // 付款后凭核销码到总仓或任意门店整单提货（后端按自提口径写占位地址）。
  onSpecsDone() {
    if (this.data.busy || this.data.skuStock < this.data.quantity) return;
    const pickup = this.data.fulfillment === 'pickup';
    // 自提单必须落到具体门店 + 可核实提货人，后端同一套校验；前端先拦一次，
    // 免得走到建单才收到 409「请选择已启用的总仓或门店自提点」。
    const contactName = String(this.data.pickupContactName || '').trim();
    const contactPhone = String(this.data.pickupContactPhone || '').trim();
    if (pickup) {
      if (!this.data.pickupPointId) { wx.showToast({ title: '请选择自提门店', icon: 'none' }); return; }
      if (!contactName) { wx.showToast({ title: '请填写提货人姓名', icon: 'none' }); return; }
      if (!/^1[3-9]\d{9}$/.test(contactPhone)) { wx.showToast({ title: '请填写 11 位手机号', icon: 'none' }); return; }
    }
    this.setData({ busy: true, showSpecs: false });
    const items = [{ productId: this.data.id, quantity: this.data.quantity }];
    if (this.data.skuId) items[0].skuId = this.data.skuId;
    const submit = address => api.request('member/orders', 'POST', {
      items,
      fulfillment: pickup ? 'pickup' : 'delivery',
      ...(pickup
        ? { pickupPointId: this.data.pickupPointId, pickupContact: { name: contactName, phone: contactPhone } }
        : { address: { name: address.name, phone: address.phone, address: address.address } })
    }, true).then(order => {
      if (!order || !order.id) throw Error('下单未成功，请重试');
      routes.open('/pages/cashier/index?id=' + encodeURIComponent(order.id));
    });
    const run = pickup ? submit(null) : api.request('member/addresses', 'GET', undefined, true).then(rows => {
      const list = rows || [];
      const address = list.filter(row => row.isDefault)[0] || list[0];
      if (!address) {
        // 没有收货地址时直接打开「新增地址」表单，保存后回到本页自动继续下单（2026-12-11）。
        this.pendingDeliverySubmit = true;
        wx.navigateTo({
          url: '/pages/addresses/index?from=checkout&add=1',
          fail: e => { this.pendingDeliverySubmit = false; wx.showToast({ title: e.errMsg || '地址页面未打开', icon: 'none' }); }
        });
        return null;
      }
      return submit(address);
    });
    return run.catch(error => {
      const code = String((error && error.code) || '');
      if (/LOGIN_REQUIRED/.test(code)) { wx.showToast({ title: '请先登录', icon: 'none' }); return; }
      wx.showToast({ title: error.message || '下单失败，请重试', icon: 'none' });
    }).finally(() => this.setData({ busy: false }));
  },

  onShareAppMessage() {
    return { title: this.data.product ? this.data.product.name : '渔洲易选商城 · 易货专区', path: '/pages/barter-detail/index?id=' + encodeURIComponent(this.data.id) };
  }
});
