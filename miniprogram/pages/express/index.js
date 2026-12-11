const api = require('../../utils/api');
const d = require('../../utils/design');

/** Unix 秒 → 「11-27 14:05」。轨迹时间是秒，不是毫秒。 */
function formatTime(at) {
  const value = Number(at) || 0;
  if (!value) return '';
  const date = new Date(value * 1000);
  const pad = n => String(n).padStart(2, '0');
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

Page({
  data: { title: '物流轨迹', statusBarHeight: 24, navigationHeight: 44, loading: false, error: '', info: {}, nodes: [] },
  onLoad(query) {
    d.init(this, '物流轨迹');
    this.orderId = String(query.id || '');
    this.load();
  },
  onBack: d.back,
  onRetry() { this.load(); },
  load() {
    if (!this.orderId) { this.setData({ error: '缺少订单号' }); return Promise.resolve(); }
    this.setData({ loading: true, error: '' });
    return api.request('member/orders/' + encodeURIComponent(this.orderId) + '/express', 'GET', undefined, true)
      .then(data => {
        this.setData({
          info: data || {},
          nodes: ((data && data.nodes) || []).map(node => ({ ...node, timeText: formatTime(node.at) })),
          loading: false
        });
      })
      .catch(error => this.setData({ error: error.message, loading: false }));
  },
  onCopy() {
    const waybillId = this.data.info.waybillId;
    if (!waybillId) return;
    wx.setClipboardData({ data: waybillId, success: () => wx.showToast({ title: '运单号已复制', icon: 'none' }) });
  }
});
