const api = require('../../utils/api');
const d = require('../../utils/design');
const m = require('../../utils/member');
const manifest = require('../../data/design-manifest');
const routes = require('../../utils/design-routes');
const { paymentSummary } = require('../../utils/payment-summary');
Page({
  data: { fulfillment: 'pickup', pickupAllowed: true, pickupManaged: false, quote: null, addresses: [], addressId: '', pickupPoints: [], pickupPointId: '', pickupContactName: '', pickupContactPhone: '', note: '', loading: false, saving: false, error: '', showDiscount: false },
  onLoad(o) { d.init(this, '确认订单'); this.productId = o.id; this.setData({ pickupManaged: manifest.savingsIds.concat(manifest.specialIds).includes(o.id) || manifest.dynamicConsumptionId(o.id, o.area) || manifest.dynamicSpecialId(o.id, o.area) }); this.quantity = Number(o.quantity || 1); this.skuId = o.skuId || ''; this.requestId = m.requestId(); this.valid = (manifest.accountCheckoutIds.includes(o.id) || manifest.dynamicProductId(o.id, o.area)) && Number.isInteger(this.quantity) && this.quantity >= 1 && this.quantity <= 999; if (!this.valid) this.setData({ error: '请选择有效商城商品和数量' }); },
  onShow() { if (this.valid && !this.orderId) this.loadAddresses(); },
  onBack: d.back,
  loadAddresses() { return Promise.all([api.request('member/addresses', 'GET', undefined, true), api.request('member/pickup/points', 'GET', undefined, true)]).then(([rows, points]) => {
    if (!rows) throw Error('请启动商城后台');
    // 有地址了就把「已经引导过」的标记复位，下次地址被删光仍然会主动弹新增表单
    if (rows.length) this.addressPrompted = false;
    const selected = rows.find(r => r.id === this.data.addressId) || rows.find(r => r.isDefault) || rows[0];
    const list = Array.isArray(points) ? points : [];
    const point = list.find(p => p.id === this.data.pickupPointId) || list[0];
    this.setData({ addresses: rows, addressId: selected ? selected.id : '', pickupPoints: list, pickupPointId: point ? point.id : '', ...(this.data.pickupContactName ? {} : { pickupContactName: selected ? selected.name : '' }), ...(this.data.pickupContactPhone ? {} : { pickupContactPhone: selected ? selected.phone : '' }) });
    return this.loadQuote();
  }).catch(e => this.setData({ error: e.message })); },
  loadPickupPoints() { return api.request('member/pickup/points', 'GET', undefined, true).then(rows => { const list = Array.isArray(rows) ? rows : []; const point = list.find(p => p.id === this.data.pickupPointId) || list[0]; this.setData({ pickupPoints: list, pickupPointId: point ? point.id : '' }); }).catch(e => this.setData({ error: e.message })); },
  onPickupPoint() { if (this.data.saving || this.data.loading || this.orderId) return; const rows = this.data.pickupPoints || []; if (!rows.length) { d.notice('暂无可选自提门店', '平台还没有配置启用的自提点，请先联系商家。'); return; } wx.showActionSheet({ itemList: rows.map(p => p.name + ' · ' + p.address), success: r => { const point = rows[r.tapIndex]; this.setData({ pickupPointId: point.id }); this.loadQuote(); } }); },
  onPickupContactName(e) { this.setData({ pickupContactName: e.detail.value }); },
  onPickupContactPhone(e) { this.setData({ pickupContactPhone: e.detail.value }); },
  values() { return { productId: this.productId, quantity: this.quantity, skuId: this.skuId, fulfillment: this.data.fulfillment, addressId: this.data.addressId, pickupPointId: this.data.pickupPointId, pickupContact: { name: this.data.pickupContactName, phone: this.data.pickupContactPhone }, requestId: this.requestId }; },
  loadQuote(retried) {
    const revision = this.quoteRevision = (this.quoteRevision || 0) + 1;
    this.setData({ loading: true, error: '' });
    return api.request('member/checkout/quote', 'POST', this.values(), true).then(q => { if (!q) throw Error('请启动商城后台'); if (revision !== this.quoteRevision) return; if (q.pickupAllowed === false && this.data.fulfillment === 'pickup') { this.setData({ fulfillment: 'delivery', pickupAllowed: false }); return this.loadQuote(true); } this.setData({ quote: { ...q, image: api.image(q.image, 240) }, bill: paymentSummary(q), ...(typeof q.pickupAllowed === 'boolean' ? { pickupAllowed: q.pickupAllowed } : {}), ...(q.pickupAllowed === true ? { pickupManaged: true } : {}) }); if (this.promptAddressOnce()) return; }).catch(e => { if (revision !== this.quoteRevision) return; if (!retried && this.data.fulfillment === 'pickup' && /仅支持配送/.test(e.message || '')) { this.setData({ fulfillment: 'delivery', pickupAllowed: false }); return this.loadQuote(true); } this.setData({ error: e.message, quote: null }); }).finally(() => { if (revision === this.quoteRevision) this.setData({ loading: false }); });
  },
  onFulfillment(e) { if (this.data.saving || this.orderId || e.currentTarget.dataset.id === 'pickup' && !this.data.pickupAllowed) return; const next = e.currentTarget.dataset.id; this.setData({ fulfillment: next }); if (next === 'delivery' && !(this.data.addresses || []).length) this.openAddressAdd(); return this.loadQuote(); },
  // 缺地址时直接把会员送进「新增地址」表单，保存后自动回到本页重新报价，
  // 不用再绕去「我的 → 收货地址」再找回来（2026-12-11）。
  // addressPrompted 只拦「报价回调自动弹」这一路，避免会员取消后一回来又被弹进去；
  // 会员主动点「配送 / 地址栏 / 提交订单」时不受它限制。
  openAddressAdd() { this.addressPrompted = true; wx.navigateTo({ url: '/pages/addresses/index?from=checkout&add=1', fail: e => { this.addressPrompted = false; d.notice('地址页面未打开', e.errMsg || '请稍后重试'); } }); },
  promptAddressOnce() { if (this.data.fulfillment !== 'delivery' || (this.data.addresses || []).length || this.addressPrompted) return false; this.openAddressAdd(); return true; },
  onAddress() { if (this.data.saving || this.orderId) return; const rows = this.data.addresses || []; if (!rows.length) { this.openAddressAdd(); return; } wx.showActionSheet({ itemList: rows.map(r => r.name + ' · ' + r.address).concat(['管理 / 新增收货地址']), success: r => { if (r.tapIndex === rows.length) { routes.open('/pages/addresses/index?from=checkout'); return; } this.setData({ addressId: rows[r.tapIndex].id }); this.loadQuote(); } }); },
  onNote(e) { this.setData({ note: e.detail.value }); },
  onQuantity(e) { if (this.data.saving || this.data.loading || this.orderId || !this.data.quote) return; const n = this.quantity + Number(e.currentTarget.dataset.delta); if (!Number.isInteger(n) || n < 1 || n > Math.min(999, this.data.quote.stock)) return; this.quantity = n; this.loadQuote(); },
  onDiscount() { this.setData({ showDiscount: true }); },
  onCloseDiscount() { this.setData({ showDiscount: false }); },
  onIgnore() {},
  onRetry() { if (this.valid) this.loadAddresses(); },
  onSubmit() {
    if (this.data.saving || this.data.loading || !this.data.quote || this.data.error) return;
    if (this.orderId) { routes.open('/pages/cashier/index?id=' + encodeURIComponent(this.orderId)); return; }
    if (this.data.fulfillment === 'pickup') {
      if (!this.data.pickupPointId || !this.data.quote.pickupPoint) { d.notice('请选择自提门店', '自提订单必须选择具体的总仓或门店，付款后才能生成提货码。'); return; }
      if (!this.data.pickupContactName.trim()) { d.notice('请填写提货人姓名', '提货时需要核对提货人身份。'); return; }
      if (!/^1[3-9]\d{9}$/.test(this.data.pickupContactPhone.trim())) { d.notice('请填写有效手机号', '用于到店提货核验，请填写 11 位手机号。'); return; }
    }
    if (this.data.quote.addressRequired) { this.openAddressAdd(); return; }
    this.setData({ saving: true, error: '' });
    return api.request('member/checkout/orders', 'POST', { ...this.values(), requestId: this.requestId, note: this.data.note }, true).then(order => { if (!order) throw Error('订单未提交'); this.orderId = order.id; routes.open('/pages/cashier/index?id=' + encodeURIComponent(order.id)); }).catch(e => { this.setData({ error: e.message }); }).finally(() => this.setData({ saving: false }));
  }
});
