const m = require('../../utils/member');
const d = require('../../utils/design');
const { accountText, reportingPointsDisplay } = require('../../utils/amount');
const voucherText = value => (Number(value) < 0 ? '-' : '') + reportingPointsDisplay(Math.abs(Number(value)));
const certificateCurrency = 'subscription_certificate';
const voucherTypes = [
  { id: 'currency_cny', label: '抵扣券' },
  { id: 'currency_xfq', label: '消费券' },
  { id: 'currency_lmt', label: '消费积分' },
  { id: 'currency_bdjf', label: '算力积分' },
  { id: certificateCurrency, label: '认购凭证' }
];
// 认购券 currency_ns 已退休为只读认购凭证：旧链接重定向到凭证明细，不再作为权益账户使用。
const voucherType = id => voucherTypes.find(type => type.id === (id === 'currency_ns' ? certificateCurrency : id)) || voucherTypes[0];
// 明细按北京时间自然日筛选，与后端 member/wallet 的 from/to 口径一致（闭区间，单日即 from === to）。
const beijingDay = offset => new Date(Date.now() + 8 * 3600000 - offset * 86400000).toISOString().slice(0, 10);
const rangeLabel = (from, to) => !from && !to ? '全部时间' : from && to ? (from === to ? from : from + ' 至 ' + to) : from ? from + ' 起' : '至 ' + to;
const presetRanges = [{ id: 'all', name: '全部' }, { id: 'today', name: '今天' }, { id: 'week', name: '近7天' }, { id: 'month', name: '本月' }];
// 行金额与区间合计必须用同一套格式化规则，否则「明细相加」和「合计」会对不上。
const amountText = (currency, readOnly, value) => {
  const amount = Number(value || 0), sign = amount > 0 ? '+' : '';
  if (readOnly) return sign + amount.toFixed(2);
  if (currency === 'currency_lmt' || currency === 'currency_xfq') return sign + voucherText(amount);
  if (currency === 'currency_bdjf') return sign + accountText(amount).replace(/\.0+$/, '');
  return sign + accountText(amount);
};
Page({
  data: { accounts: voucherTypes, currency: 'currency_cny', label: '抵扣券', value: '—', rows: [], page: 1, total: 0, loading: false, error: '', readOnly: false,
    ranges: presetRanges, range: 'all', from: '', to: '', today: '', rangeLabel: '全部时间', hasRange: false, rangeCount: 0, rangeNet: '', pages: 0 },
  onLoad(options = {}) {
    d.init(this, '我的券');
    const type = voucherType(options.currency);
    this.setData({ currency: type.id, label: type.label, title: type.label + '明细', readOnly: type.id === certificateCurrency, today: beijingDay(0) });
  },
  onBack: d.back,
  onSwitch() {
    wx.showActionSheet({ itemList: this.data.accounts.map(a => a.label), success: r => {
      const type = this.data.accounts[r.tapIndex];
      if (type) this.onAccount({ currentTarget: { dataset: { id: type.id } } });
    } });
  },
  onShow() { return this.load(); },
  // 换账户保留所选时间段：会员常要把同一段时间在几个账户间对着看。
  applyRange(range, from, to) {
    // 先按所选区间把文案和筛选状态落地，再取数；合计等响应回来才填，避免旧数字挂在新日期下。
    this.setData({ range, from, to, page: 1, today: beijingDay(0), rangeLabel: rangeLabel(from, to), hasRange: Boolean(from || to), rangeCount: 0, rangeNet: '' });
    return this.load();
  },
  onRange(e) {
    const id = e.currentTarget.dataset.id, today = beijingDay(0);
    const preset = id === 'today' ? { from: today, to: today }
      : id === 'week' ? { from: beijingDay(6), to: today }
      : id === 'month' ? { from: today.slice(0, 8) + '01', to: today }
      : { from: '', to: '' };
    return this.applyRange(id, preset.from, preset.to);
  },
  onPickFrom(e) {
    const from = e.detail.value;
    // 起止颠倒时以刚改的那一端为准，不报错打断操作。
    return this.applyRange('custom', from, this.data.to && this.data.to < from ? from : this.data.to);
  },
  onPickTo(e) {
    const to = e.detail.value;
    return this.applyRange('custom', this.data.from && this.data.from > to ? to : this.data.from, to);
  },
  onClearRange() { return this.applyRange('all', '', ''); },
  load() {
    const currency = this.data.currency, page = this.data.page, from = this.data.from, to = this.data.to;
    const voucher = ['currency_lmt', 'currency_xfq'].includes(currency), readOnly = currency === certificateCurrency;
    const sequence = (this.walletLoadSequence || 0) + 1;
    this.walletLoadSequence = sequence;
    return m.load(this, 'member/wallet?' + m.api.query({ currency, page, limit: 10, from, to }), true, data => {
      if (this.walletLoadSequence !== sequence) return;
      const filtered = data.filtered || { count: 0, netMoney: 0 };
      this.setData({ ...data, readOnly, title: data.label + '明细', value: voucher ? reportingPointsDisplay(data.value) : data.value,
        rangeLabel: rangeLabel(from, to), hasRange: Boolean(from || to), rangeCount: Number(filtered.count || 0),
        rangeNet: amountText(currency, readOnly, filtered.netMoney),
        pages: Math.max(1, Math.ceil(Number(data.total || 0) / (Number(data.limit) || 10))),
        rows: data.rows.map(r => ({ ...m.row(r), amountText: amountText(currency, readOnly, r.money) })) });
    });
  },
  onRetry() { return this.load(); },
  onAccount(e) {
    const type = voucherType(e.currentTarget.dataset.id);
    this.setData({ currency: type.id, label: type.label, title: type.label + '明细', page: 1, value: '—', rows: [], total: 0, pages: 0, readOnly: type.id === certificateCurrency });
    return this.load();
  },
  onPage(e) {
    const page = this.data.page + Number(e.currentTarget.dataset.delta);
    if (page > 0 && (page - 1) * 10 < this.data.total) { this.setData({ page }); return this.load(); }
  }
});
