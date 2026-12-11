const api = require('../../utils/api');
const design = require('../../utils/design');
const routes = require('../../utils/design-routes');
const navigation = require('../../utils/main-navigation');
const nearby = require('../../utils/nearby-stores');
const { offlinePaymentSummary } = require('../../utils/payment-summary');
const titles = { list: '门店热卖', store: '门店主页', product: '商品详情', checkout: '确认订单', order: '订单与核销码', orders: '我的门店订单', staff: '店员整单核销', pickup: '自提订单与核销码', merchant: '我的门店 · 经营与提现' };
const financeMoney = n => ((n || 0) / 100).toFixed(2);
const financeStates = { waiting: '核销后等待期', configuration_missing: '下单时结算规则未配置', credited: '已结算', requested: '待审核', approved: '审核通过，待打款', rejected: '已驳回，冻结已释放', simulation_paid: '演示完成，非真实打款', not_needed: '无现金部分', simulation_no_payout: '演示记账，无真实现金', provider_unconfigured: '第三方支付待接入' };
function open(view, id, quantity) { return routes.open('/pages/offline-detail/index?' + api.query({ view, id, quantity })); }
function time(value) { return value ? new Date(value).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : ''; }
function image(row) { return { ...row, image: api.image(row.image || '/assets/brand-yuzhou.png'), detailImages: (row.detailImages || []).map(url=>api.image(url)) }; }
function storeCard(row) { return { ...row, image: api.image(row.image || row.coverImage || '/assets/detail-hero-photo.png') }; }
function pngSource(order) {
  if (!order.qrImage || !wx.env || !wx.env.USER_DATA_PATH || typeof wx.getFileSystemManager !== 'function') return Promise.resolve(order.qrImage || '');
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(order.qrImage)) return Promise.reject(new Error('核销码图片无效，请刷新'));
  const filePath = wx.env.USER_DATA_PATH + '/redemption-' + String(order.id).replace(/[^a-zA-Z0-9_-]/g, '') + '.png';
  return new Promise((resolve, reject) => wx.getFileSystemManager().writeFile({ filePath, data: order.qrImage.split(',')[1], encoding: 'base64', success: () => resolve(filePath), fail: () => reject(new Error('核销码图片保存失败，请刷新')) }));
}
Page({
  data: { merchant: null, merchantAccount: null, merchantAccountIndex: 0, withdrawAmount: '', withdrawPayee: '', withdrawBank: '', withdrawNumber: '', locationState: 'idle', locationText: '', locating: false, hasNearby: false, view: 'list', title: '门店热卖', stores: [], products: [], store: null, product: null, quote: null, bill: null, showDiscount: false, order: null, orders: [], staffStores: [], scanOrder: null, code: '', wholeOrder: false, signatureImage: null, photoImage: null, canManualCode: true, quantity: 1, keyword: '', category: '全部', categories: ['全部', '海鲜餐饮', '礼盒自提'], loading: false, busy: false, error: '', statusBarHeight: 24, navigationHeight: 44 },
  onLoad(options) {
    if (options.view === 'orders') { this.redirecting = true; wx.redirectTo({ url: '/pages/orders/index?channel=offline' }); return; }
    const view = Object.prototype.hasOwnProperty.call(titles, options.view) ? options.view : 'list';
    this.id = options.id || ''; this.requestId = 'offline-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
    const platform = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo().platform : 'devtools';
    this.setData({ view, quantity: Math.max(1, Math.min(999, Number(options.quantity) || 1)), canManualCode: platform === 'devtools' }); design.init(this, titles[view]);
    if (typeof wx.setBackgroundTextStyle === 'function') wx.setBackgroundTextStyle({ textStyle: 'light' });
    if (typeof wx.setNavigationBarColor === 'function') wx.setNavigationBarColor({ frontColor: '#ffffff', backgroundColor: '#0c4da4' });
  },
  onShow() { if (this.redirecting) return; this.visible = true; this.load(); if (this.data.view === 'list' && (!this.locationAttempted || this.data.locationState === 'ready' && Date.now() - this.locationAt > 60000)) this.locate(); },
  onHide() { this.visible = false; clearTimeout(this.orderTimer); },
  onUnload() { this.visible = false; this.disposed = true; clearTimeout(this.orderTimer); },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onBack() { wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/index' }) }); },
  onRetry() { this.load(); },
  onRefreshOrder() { this.load(); },
  load() {
    if (this.loadingRequest) return this.loadingRequest;
    clearTimeout(this.orderTimer); this.setData({ loading: true, error: '' });
    const view = this.data.view;
    let pending;
    if (view === 'list') pending = api.request('shop/offline/stores').then(rows => { this.allStores = rows.map(storeCard); this.filterStores(); });
    else if (view === 'store') pending = api.request('shop/offline/stores/' + encodeURIComponent(this.id)).then(row => this.setData({ store: storeCard(row), products: row.products.map(image) }));
    else if (view === 'product') pending = api.request('shop/offline/products/' + encodeURIComponent(this.id)).then(row => { this.setData({ product: image(row) }); this.updateTotal(); });
    else if (view === 'checkout') pending = api.request('member/offline/quote', 'POST', { productId: this.id, quantity: this.data.quantity }, true).then(quote => this.setData({ bill: offlinePaymentSummary(quote), quote: { ...quote, image: api.image(quote.image), topup: (quote.topupCents / 100).toFixed(2), validityText: quote.validity === 'unlimited' ? '不限期' : '付款成功后' + quote.validDays + '天' } }));
    else if (view === 'order') pending = api.request('member/offline/orders/' + encodeURIComponent(this.id), 'GET', undefined, true).then(order => pngSource(order).then(qrImage => this.setData({ order: { ...image(order), qrImage, paidTime: time(order.paidAt), redeemedTime: time(order.redeemedAt) } })));
    else if (view === 'pickup') pending = api.request('member/pickup/orders/' + encodeURIComponent(this.id), 'GET', undefined, true).then(order => pngSource(order).then(qrImage => this.setData({ order: { ...order, qrImage, paidTime: time(order.paidAt), redeemedTime: time(order.redeemedAt) } })));
    else if (view === 'staff') pending = api.request('member/offline/staff', 'GET', undefined, true).then(data => this.setData({ staffStores: data.stores }));
    else if (view === 'merchant') pending = api.request('member/offline/merchant', 'GET', undefined, true).then(data => {
      const accounts = data.accounts.map(a => ({ ...a, label: a.storeName + ' · ' + a.bookName, available: financeMoney(a.availableCents), frozen: financeMoney(a.frozenCents), debt: financeMoney(a.debtCents), paid: financeMoney(a.paidCents) }));
      const index = Math.max(0, accounts.findIndex(a => a.id === this.data.merchantAccount?.id));
      this.setData({ merchant: { ...data, accounts, orders: (data.orders || []).map(r => ({ ...r, total: financeMoney(r.totalCents), stateName: ({unpaid:"待付款",paid:"待核销",redeemed:"已核销",refund_pending:"退款审核中",refunding:"退款处理中",refunded:"已退款",cancelled:"已取消",expired:"已过期"})[r.status] || r.status, date: time(r.createdAt) })), settlements: data.settlements.map(r => ({ ...r, base: financeMoney(r.baseCents), fee: r.feeCents === null ? '待配置' : financeMoney(r.feeCents), net: r.status === 'credited' ? financeMoney(r.netCents) : '等待入账', cash: financeMoney(r.cashCents), electronic: financeMoney(r.electronicExcludedCents), consumption: financeMoney(r.consumptionCents), stateName: financeStates[r.status], cashStateName: financeStates[r.cashStatus], dueTime: time(r.dueAt), redeemedTime: time(r.redeemedAt) })), withdrawals: data.withdrawals.map(r => ({ ...r, amount: financeMoney(r.amountCents), stateName: financeStates[r.status], date: time(r.createdAt) })) }, merchantAccountIndex: index, merchantAccount: accounts[index] || null });
    });
    this.loadingRequest = Promise.resolve(pending).catch(error => this.setData({ error: error.message })).finally(() => {
      this.loadingRequest = null; this.setData({ loading: false });
      if (['order', 'pickup'].includes(view) && this.visible && ['unpaid', 'paid', 'refund_pending'].includes(this.data.order?.state)) this.orderTimer = setTimeout(() => this.load(), 5000);
    }); return this.loadingRequest;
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
      if (!point) return;
      if (this.disposed) return;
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
  onMerchantAccount(event) { const index = Number(event.detail.value); this.setData({ merchantAccountIndex: index, merchantAccount: this.data.merchant.accounts[index] }); },
  onMerchantField(event) {
    const field = event.currentTarget.dataset.field;
    if (this.data.busy || !['withdrawAmount', 'withdrawPayee', 'withdrawBank', 'withdrawNumber'].includes(field)) return;
    this.setData({ [field]: event.detail.value }); this.withdrawRequestId = null;
  },
  onMerchantWithdraw() {
    const account = this.data.merchantAccount; if (!account || this.data.busy) return;
    this.withdrawRequestId ||= 'merchant-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
    return this.run(() => api.request('member/offline/merchant-withdrawals', 'POST', { accountId: account.id, amount: this.data.withdrawAmount || '', payeeName: this.data.withdrawPayee || '', bankName: this.data.withdrawBank || '', accountNumber: this.data.withdrawNumber || '', version: account.version, requestId: this.withdrawRequestId }, true).then(() => {
      this.withdrawRequestId = null; this.setData({ withdrawAmount: '' }); wx.showToast({ title: '已提交平台审核', icon: 'success' }); return this.load();
    }));
  },
  onStore(event) { open('store', event.currentTarget.dataset.id); },
  onProduct(event) { open('product', event.currentTarget.dataset.id); },
  onQuantity(event) { const quantity = Math.min(999, Math.max(1, this.data.quantity + Number(event.currentTarget.dataset.delta))); this.setData({ quantity }); this.updateTotal(); },
  updateTotal() { if (this.data.product) this.setData({ productTotal: (this.data.product.unitCents * this.data.quantity / 100).toFixed(2), productReward: (this.data.product.rewardUnits * this.data.quantity / 10000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') }); },
  onCheckout() { if (this.data.product?.paymentRuleReady === false) return; open('checkout', this.id, this.data.quantity); },
  onDiscount() { this.setData({ showDiscount: true }); },
  onCloseDiscount() { this.setData({ showDiscount: false }); },
  onIgnore() {},
  onSubmitOrder() {
    const quote = this.data.quote; if (!quote || this.data.busy) return;
    return this.run(() => api.request('member/offline/orders', 'POST', { productId: this.id, quantity: this.data.quantity, requestId: this.requestId, quoteToken: quote.quoteToken }, true).then(order => wx.redirectTo({ url: '/pages/offline-detail/index?view=order&id=' + encodeURIComponent(order.id) })));
  },
  run(fn) {
    if (this.data.busy) return Promise.resolve(); this.setData({ busy: true });
    return Promise.resolve().then(fn).catch(error => { design.notice('操作未完成', error.message); this.setData({ error: error.message }); }).finally(() => this.setData({ busy: false }));
  },
  /** 门店订单真实在线支付：服务端下单 → wx.requestPayment → 等回调落账后刷新 */
  onWechatPay() {
    const order = this.data.order;
    if (!order?.canWechatPay || this.data.busy) return;
    return this.run(() => api.request('member/offline/orders/' + order.id + '/prepay', 'POST', {}, true)
      .then(params => {
        if (!params || !params.package) throw Error('下单结果不完整，请重试');
        return new Promise((resolve, reject) => {
          wx.requestPayment({
            timeStamp: String(params.timeStamp), nonceStr: params.nonceStr, package: params.package,
            signType: params.signType || 'RSA', paySign: params.paySign,
            success: resolve,
            fail: error => reject(Object.assign(Error('支付未完成'), { errMsg: error.errMsg || '' }))
          });
        });
      })
      // 微信 success 只代表客户端拉起成功，到账以服务端回调为准：稍等再拉一次订单
      .then(() => new Promise(resolve => setTimeout(resolve, 1200)))
      .then(() => this.load())
      .catch(error => {
        const raw = String(error.errMsg || '');
        if (raw.indexOf('cancel') >= 0) { wx.showToast({ title: '已取消支付', icon: 'none' }); return; }
        throw Object.assign(error, { message: raw ? error.message + '：' + raw.replace(/^requestPayment:fail\s*/i, '').slice(0, 60) : error.message });
      }));
  },
  onPay() { const order = this.data.order; if (!order?.canPay) return; return this.run(() => api.request('member/offline/orders/' + order.id + '/pay', 'POST', { version: order.version }, true).then(() => this.load())); },
  onCancel() {
    const order = this.data.order; if (!order?.canCancel || this.data.busy) return;
    wx.showModal({ title: '取消未付款订单', content: '确认取消本单全部商品并恢复预留库存？', success: result => { if (result.confirm) this.run(() => api.request('member/offline/orders/' + order.id + '/cancel', 'POST', { version: order.version }, true).then(() => this.load())); } });
  },
  onRefund() {
    const order = this.data.order; if (!order?.canRefund || this.data.busy) return;
    wx.showModal({ title: '申请未核销退款', content: '审核通过后按实际付款组成分别处理；本单现金 ' + order.cash + (order.electronicUnits > 0 ? '、历史抵扣券 ' + order.electronic : '') + '、消费券 ' + order.consumption + '。请填写原因。', editable: true, placeholderText: '退款原因', success: result => { if (!result.confirm) return; const reason = String(result.content || '').trim(); if (!reason) { design.notice('请填写原因', '退款申请需要填写原因'); return; } this.run(() => api.request('member/offline/orders/' + order.id + '/refund', 'POST', { version: order.version, reason }, true).then(() => this.load())); } });
  },
  onPickupPayment() { routes.open('/pages/cashier/index?id=' + encodeURIComponent(this.id)); },
  onPickupRefund() { const order = this.data.order; if (!order?.canRefund || this.data.busy) return; wx.showModal({ title: '申请退款', content: '请填写退款原因，平台审核期间不能核销提货。', editable: true, success: r => { const reason = String(r.content || '').trim(); if (r.confirm && reason) this.run(() => api.request('member/orders/' + order.id + '/refund', 'POST', { reason, updatedAt: order.updatedAt }, true).then(() => this.load())); } }); },
  onOrders() { routes.open('/pages/orders/index?channel=offline'); },
  switchTab: navigation.switchTab,
  onOrder(event) { open('order', event.currentTarget.dataset.id); },
  onBrowse() { routes.open('/pages/offline/index'); },
  onStaff() { open('staff'); },
  onMy() { wx.switchTab({ url: '/pages/account/index' }); },
  onHome() { wx.switchTab({ url: '/pages/home/index' }); },
  onPhone() { const phone = this.data.store?.phone; if (phone) wx.makePhoneCall({ phoneNumber: phone }); },
  onNavigate() { const store = this.data.store; if (!nearby.validPoint(store) || typeof wx.openLocation !== 'function') return; wx.openLocation({ latitude: store.latitude, longitude: store.longitude, name: store.name, address: [store.city, store.address].filter(Boolean).join(' '), scale: 17, fail: () => design.notice('地图暂未打开', '请稍后重试，也可按门店地址到店。') }); },
  onCode(event) { this.setData({ code: event.detail.value, scanOrder: null, wholeOrder: false }); },
  onScan() {
    if (this.data.busy || !this.data.staffStores.length) return;
    if (typeof wx.scanCode !== 'function') { design.notice('请在微信中扫码', '当前环境无法调用微信相机；扫码不便时可粘贴核销码内容。'); return; }
    this.setData({ scanOrder: null, wholeOrder: false, signatureImage: null, photoImage: null, scanPoints: [], scanPointId: '', scanPointName: '' });
    wx.scanCode({ onlyFromCamera: true, scanType: ['qrCode'], success: result => { this.setData({ code: result.result }); this.inspect(); }, fail: error => { if (!/cancel/.test(error.errMsg || '')) design.notice('扫码未完成', '请重新扫描顾客的门店订单核销码'); } });
  },
  onInspect() { return this.inspect(); },
  onScanPoint(event) { const point = (this.data.scanPoints || [])[Number(event.detail.value)]; if (point && !this.data.busy) this.setData({ scanPointId: point.id, scanPointName: point.name, wholeOrder: false }); },
  inspect() {
    const code = this.data.code.trim(); if (!code || this.data.busy) return;
    const area = code.startsWith('HBXPICKUP:') ? 'pickup' : 'offline';
    return this.run(() => api.request('member/' + area + '/staff/inspect', 'POST', { code }, true).then(order => { const points = order.redemptionPoints || []; const point = points.length === 1 ? points[0] : null; this.setData({ scanOrder: image(order), scanPoints: points, scanPointId: point ? point.id : '', scanPointName: point ? point.name : '', wholeOrder: false, signatureImage: null, photoImage: null, error: '' }); }));
  },
  onWholeOrder(event) { this.setData({ wholeOrder: (event.detail.value || []).includes('whole') }); },
  onEvidence(event) {
    if (this.data.busy) return;
    const kind = event.currentTarget.dataset.kind;
    design.pickImage(kind === 'signature' ? '顾客提货签字' : '提货现场照片').then(row => this.setData({ [kind + 'Image']: row })).catch(error => design.notice('凭证上传失败', error.errMsg || error.message || '请重试'));
  },
  onRemoveEvidence(event) { this.setData({ [event.currentTarget.dataset.kind + 'Image']: null }); },
  onRedeem() {
    const order = this.data.scanOrder; if (!order || !order.canRedeem || !this.data.wholeOrder || this.data.busy) return;
    if (order.pickup && !this.data.scanPointId) { design.notice('请选择实际提货点', '请选择本次实际发货的总仓或门店，用于记录提货地点。'); return; }
    if (order.pickup && !this.data.signatureImage && !this.data.photoImage) { design.notice('请上传核销凭证', '至少上传顾客签字照片或提货现场照片中的一张。'); return; }
    return this.run(() => api.request('member/' + (order.pickup ? 'pickup' : 'offline') + '/staff/' + order.id + '/redeem', 'POST', { code: this.data.code.trim(), pointId: order.pickup ? this.data.scanPointId : undefined, signatureImageId: this.data.signatureImage?.id, photoImageId: this.data.photoImage?.id, version: order.version, updatedAt: order.updatedAt, wholeOrder: true }, true).then(result => { this.setData({ scanOrder: image(result), wholeOrder: false, signatureImage: null, photoImage: null }); design.notice('整单核销成功', '本单' + result.quantity + '份已全部核销。' + (result.pickup ? '已完成订单全部商品提货，签字/现场照片已留档。' : result.rewardIssued ? '赠消费券 ' + result.rewardTotal + ' 已计入顾客现有消费券账户。' : '本商品未设置赠券。')); }));
  }
});
