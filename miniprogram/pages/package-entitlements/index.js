const api = require('../../utils/api');
const design = require('../../utils/design');

// 特惠套餐的旅游券：一次购买、分点多处核销。
// 不带 id 进来是「我有哪些套餐」，带 id 进来是「这个套餐的 4 张券」。
// 券码只做展示与二维码，不在这里核销——核销只能由场所账号扫，会员自己没有核销权限。
Page({
  data: {
    statusBarHeight: 24, navigationHeight: 44,
    orderId: '', loading: true, error: '',
    summary: null, bundle: null, openTicketId: ''
  },

  onLoad(options) {
    const orderId = options && options.id ? decodeURIComponent(options.id) : '';
    design.init(this, '我的权益包');
    this.setData({ orderId });
    return orderId ? this.loadBundle() : this.loadSummary();
  },

  loadSummary() {
    this.setData({ loading: true, error: '' });
    return api.request('member/entitlements', 'GET', undefined, true).then(summary => {
      this.setData({ summary, loading: false });
    }).catch(error => this.setData({ loading: false, error: (error && error.message) || '权益读取失败，请重试' }));
  },

  loadBundle() {
    this.setData({ loading: true, error: '' });
    return api.request('member/entitlements/' + encodeURIComponent(this.data.orderId), 'GET', undefined, true).then(bundle => {
      const tickets = (bundle.tickets || []).map(ticket => ({
        ...ticket,
        expireText: String(ticket.expireAt || '').slice(0, 10),
        items: (ticket.items || []).map(item => ({ ...item, text: '剩余 ' + item.remaining + ' / ' + item.totalQty }))
      }));
      this.setData({ bundle: { ...bundle, tickets }, loading: false });
    }).catch(error => this.setData({ loading: false, error: (error && error.message) || '权益读取失败，请重试' }));
  },

  onOpenOrder(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/package-entitlements/index?id=' + encodeURIComponent(id) });
  },

  // 券多了以后一屏放不下，点标题折叠/展开，避免每张券的明细都占满屏
  onToggleTicket(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({ openTicketId: this.data.openTicketId === id ? '' : id });
  },

  onPreviewCode(event) {
    const src = event.currentTarget.dataset.src;
    if (src) wx.previewImage({ urls: [src] });
  },

  onRetry() { return this.data.orderId ? this.loadBundle() : this.loadSummary(); },
  onBack() { design.back(); },
  onShareAppMessage() { return { title: '渔洲易选商城 · 我的权益包', path: '/pages/home/index' }; }
});
