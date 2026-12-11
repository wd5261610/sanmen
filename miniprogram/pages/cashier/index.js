const api = require('../../utils/api');
const d = require('../../utils/design');
const routes = require('../../utils/design-routes');
const { paymentSummary } = require('../../utils/payment-summary');
// 赠送权益发放口径：付款成功不发，自提核销 / 配送签收才发（配送单发货满 7 天未签收则自动签收）。
// 必须在付款前讲清楚，否则会员付完钱看不到到账会当成漏发来投诉。
const rewardAmounts = p => {
  if (!p) return [];
  // 抵扣券没有「元」这个单位，就是一个数量：16888 抵扣券，不是「16888 元抵扣券」。
  const parts = [], num = value => String(value).replace(/\.0+$/, '');
  if (Number(p.voucher) > 0) parts.push(num(p.voucher) + ' 抵扣券');
  const points = p.points != null ? p.points : (Number(p.units) > 0 ? String(Number(p.units) / 10000) : '');
  if (Number(points) > 0) parts.push(num(points) + ' 算力积分');
  return parts;
};
const rewardNote = c => {
  if (!c || c.payment && c.payment.barter) return '';
  const parts = rewardAmounts(c.reportingPointsPolicy);
  if (!parts.length) return '';
  const line = parts.join(' + ');
  if (c.reportingPointsReward) return '赠送权益已到账：' + line;
  if (c.state === 'refunded' || c.state === 'cancelled') return '赠送权益未发放：' + line;
  if (c.fulfillment === 'pickup') return '核销提货后发放：' + line;
  return '确认收货后发放：' + line + '（发货满 ' + (c.autoReceiveDays || 10) + ' 天未确认，系统自动确认收货并发放）';
};
Page({
  data: { cashier: null, bill: null, showDiscount: false, loading: false, saving: false, error: '' },
  onLoad(o) { d.init(this, '收银台'); this.orderId = o.id; },
  onShow() { this.loadCashier(); },
  onBack: d.back,
  loadCashier() { if (!this.orderId) { this.setData({ error: '订单不存在' }); return; } this.setData({ loading: true, error: '' }); const query = this.method ? '?method=' + encodeURIComponent(this.method) : ''; return api.request('member/orders/' + encodeURIComponent(this.orderId) + '/cashier' + query, 'GET', undefined, true).then(cashier => { if (!cashier) throw Error('请启动商城后台'); this.setData({ cashier: { ...cashier, items: (cashier.items || []).map(item => ({ ...item, image: api.image(item.image, 240) })), rewardNote: rewardNote(cashier) }, bill: paymentSummary(cashier) }); }).catch(e => this.setData({ error: e.message })).finally(() => this.setData({ loading: false })); },
  // 切换支付方式：未付款前不落库，仅按所选方式重新试算可抵扣金额。
  onMethod(e) { const id = e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id; if (!id || id === this.method) return; this.method = id; return this.loadCashier(); },
  onRetry() { this.loadCashier(); },
  onDiscount() { this.setData({ showDiscount: true }); },
  onCloseDiscount() { this.setData({ showDiscount: false }); },
  onIgnore() {},
  onPay() {
    if (this.data.saving || this.data.loading || !this.data.cashier || !this.data.cashier.canPay) return;
    const p = this.data.cashier.payment;
    // 券一律以「券」为单位展示，只有现金用 ¥。
    // 特惠套餐 2026-12-08 起改为「消费券优先 + 现金补足」，确认框要按消费券口径说清楚。
    const electronic = Number(p.electronicRequired || 0);
    const isPackage = this.data.cashier.specialPackage === true;
    const detail = (isPackage
      ? '本订单使用消费券 ' + (p.consumptionApplied || '0.00') + ' 券' + (p.cashRequired === '0.00' ? '，无需再付现金。' : '，还需现金 ¥' + p.cashRequired + '。')
      : Number(p.voucherApplied || 0) > 0
        ? '本订单使用抵扣券 ' + p.electronicRequired + ' 券、消费券 ' + p.voucherApplied + ' 券' + (p.cashRequired === '0.00' ? '，无需再付现金。' : '，还需现金 ¥' + p.cashRequired + '。')
        : (p.cashPayment ? (electronic > 0 ? '本订单使用抵扣券 ' + p.electronicRequired + ' 券，余款在线支付 ¥' + p.cashRequired + '。' : '本订单在线支付 ¥' + p.cashRequired + '。') : '本订单将扣除抵扣券 ' + p.electronicRequired + ' 券。'))
      // 权益不是付款就到账：把到账时点写进同一句确认，避免会员付完找不到积分。
      + (this.data.cashier.rewardNote ? '\n' + this.data.cashier.rewardNote : '');
    // 走在线收款的订单同样先确认：券一旦扣除不可撤销，必须让会员看清分摊金额。
    const settle = () => (p.wechatPay ? this.payByWechat() : this.submitPayment());
    wx.showModal({ title: '确认支付', content: detail, confirmText: '确认支付', success: r => { if (r.confirm) settle(); } });
  },
  /** 真实在线支付：服务端下单拿参数 → wx.requestPayment → 回调到账后刷新收银台 */
  payByWechat() {
    if (this.data.saving) return;
    this.setData({ saving: true, error: '' });
    const orderId = this.orderId;
    // 必须带上所选支付方式：混合支付时渠道只收「券抵扣后的现金部分」，
    // 漏传会按默认方式算成别的金额，造成多收或少收。
    const method = this.method || (this.data.cashier.payment && this.data.cashier.payment.method) || 'electronic-cash';
    return api.request('member/pay/prepay', 'POST', { orderId, paymentMethod: method }, true)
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
      .then(() => new Promise(resolve => setTimeout(resolve, 1200)))  // 等服务端回调落库
      .then(() => this.loadCashier())
      .then(() => this.setData({ error: '' }))
      .catch(e => {
        const msg = String(e.errMsg || e.message || '');
        if (msg.indexOf('cancel') >= 0) { this.setData({ error: '' }); wx.showToast({ title: '已取消支付', icon: 'none' }); return; }
        // 把 wx.requestPayment 的 errMsg 一并带出，便于区分「环境不支持」与「服务端下单失败」
        const raw = String(e.errMsg || '').replace(/^requestPayment:fail\s*/i, '').trim();
        const text = raw ? (e.message || '支付未完成') + '：' + raw.slice(0, 60) : (e.message || '支付失败，请重试');
        this.setData({ error: text });
        return this.loadCashier().then(() => this.setData({ error: text }));
      })
      .finally(() => this.setData({ saving: false }));
  },
  submitPayment() { if (this.data.saving || !this.data.cashier.canPay) return; this.setData({ saving: true, error: '' }); const method = this.method || (this.data.cashier.payment && this.data.cashier.payment.method) || 'electronic-cash'; return api.request('member/orders/' + encodeURIComponent(this.orderId) + '/pay', 'POST', { paymentMethod: method }, true).then(() => this.loadCashier()).catch(e => { this.setData({ error: e.message }); return this.loadCashier().then(() => this.setData({ error: e.message })); }).finally(() => this.setData({ saving: false })); },
  onCancel() { if (this.data.saving || this.data.cashier.state !== 'unpaid') return; wx.showModal({ title: '取消订单', content: '取消后将释放预留库存，确定取消？', success: r => { if (!r.confirm) return; this.setData({ saving: true }); api.request('member/orders/' + encodeURIComponent(this.orderId) + '/cancel', 'POST', {}, true).then(() => this.loadCashier()).catch(e => this.setData({ error: e.message })).finally(() => this.setData({ saving: false })); } }); },
  onPickup() { routes.open('/pages/offline-detail/index?view=pickup&id=' + encodeURIComponent(this.orderId)); },
  onOrders() { routes.open('/pages/orders/index'); }
});
