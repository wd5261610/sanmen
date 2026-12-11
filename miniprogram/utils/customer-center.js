// Only use customer data for customer rows; merchant and lottery records are unrelated.
// 「总客户」与「有效客户」口径相同（都是推荐链全部会员），已去掉其中一个，避免同一数字占两格。
const metrics = [
  ['effectiveFriends', '有效好友', '人', true, 'friends'],
  ['effectiveCustomers', '有效客户', '人', true, 'customers'],
  ['spending', '消费额', '元', false, 'spending'],
  ['performance', '总业绩', '元', false, 'performance']
];
function viewData(center) {
  const friends = center.friends || [], customers = center.customers || [];
  const stats = center.customerStats || {};
  const absent = friends.length || customers.length ? '—' : 0;
  return {
    customerCount: customers.length,
    customerMetrics: metrics.map(([id, label, unit, people, detail]) => ({
      id, label, unit, people, detail,
      value: stats[id] == null ? unit === '人' ? absent : '—' : stats[id]
    })),
    inviterLabel: center.inviter ? center.inviter.name || center.inviter.memberId || '推荐官' : '暂无推荐官资料',
    inviterMemberId: center.inviter?.memberId || ''
  };
}
function filterRows(center, tab, keyword) {
  const rows = tab === 'friends' ? center.friends || [] : center.customers || [];
  const query = String(keyword || '').trim().toLocaleLowerCase();
  return rows.filter(row => String(row.name || '').toLocaleLowerCase().includes(query));
}
// 明细列表：好友＝直推，客户＝全链（含直推），每行给微信名与会员 ID，按层级、再加入时间排。
function memberRows(center, type) {
  const rows = type === 'friends' ? center.friends || [] : center.customers || [];
  const level = row => Number(row.relationDepth) || 1;
  return rows.map(row => ({
    id: row.id,
    name: row.name || row.memberId || '未设置昵称',
    memberId: row.memberId || '',
    relation: level(row) === 1 ? '本人直接推荐' : '好友推荐的会员',
    depth: level(row),
    joinedAt: String(row.createdAt || '').slice(0, 10),
    synthetic: row.source === 'synthetic'
  })).sort((a, b) => a.depth - b.depth || String(b.joinedAt).localeCompare(String(a.joinedAt)));
}
// 消费额明细：本人各板块的现金 / 抵扣券 / 消费券，后端已按「已付款且未退款」筛过。
function spendingData(center) {
  const spending = center?.customerSpending;
  const areas = Array.isArray(spending?.areas) ? spending.areas : [];
  const totals = spending?.totals || {};
  const money = value => typeof value === 'string' ? value : '—';
  return {
    spendingRows: areas.map(row => ({
      id: row.id, label: row.label,
      cash: money(row.cash), electronic: money(row.electronic), consumption: money(row.consumption),
      total: money(row.total), orders: row.orders || 0, hasAmount: row.hasAmount === true
    })),
    spendingTotals: {
      cash: money(totals.cash), electronic: money(totals.electronic),
      consumption: money(totals.consumption), total: money(totals.total)
    },
    spendingAvailable: Boolean(spending?.totals && areas.length),
    spendingEmpty: spending ? spending.hasAmount !== true : true
  };
}
function metricDetailData(center, type) {
  if (type === 'spending') {
    return { metricType: 'spending', metricTitle: '消费额明细', metricRows: [], metricSubtitle: '本人各板块消费 · 已退款订单不计', ...spendingData(center) };
  }
  const rows = type === 'customers' ? memberRows(center, 'customers') : memberRows(center, 'friends');
  const friends = (center?.friends || []).length;
  return {
    metricType: type === 'customers' ? 'customers' : 'friends',
    metricTitle: type === 'customers' ? '有效客户明细' : '有效好友明细',
    metricSubtitle: type === 'customers' ? `推荐链全部会员 · 共 ${rows.length} 人` : `本人直接推荐 · 共 ${friends} 人`,
    metricRows: rows, metricCount: rows.length,
    ...spendingData(center)
  };
}
function performanceData(center, mode) {
  const performance = center.customerPerformance;
  const key = ['cashPaid', 'cashRefunded', 'net'].includes(mode) ? mode : 'net';
  const labels = { net: '现金净业绩', cashPaid: '现金实付', cashRefunded: '已退现金本金' };
  const amount = (row, field) => typeof row?.[field] === 'string' ? row[field] : '—';
  const cells = row => ({ self: amount(row?.self, key), customers: amount(row?.customers, key), total: amount(row, key) });
  const rows = [['savings', '自营专区'], ['gifts', '特惠套餐'], ['benefits', '好物优选'], ['group', '拼团'], ['stores', '线下门店']].map(([id, label]) => ({ id, label, ...cells(performance?.byArea?.[id]) }));
  const totals = cells(performance?.totals);
  return {
    performanceMode: key, performanceModeLabel: labels[key],
    performanceTotal: amount(performance, 'total'), performanceSelf: amount(performance, 'self'), performanceCustomers: amount(performance, 'customers'),
    performanceRows: rows, performanceTotals: totals,
    performanceWide: [performance?.total, ...rows.flatMap(row => [row.self, row.customers, row.total]), ...Object.values(totals)].some(value => typeof value === 'string' && value.length > 12),
    performanceAvailable: Boolean(performance?.totals && performance?.byArea),
    performanceOfflineAvailable: performance?.offlineRecordingAvailable === true,
    performanceLocalOrders: performance?.totals?.localBookkeepingOrders || 0,
    performanceExcludedOrders: (performance?.missingPaymentOrders || 0) + (performance?.unclassifiedOrders || 0),
    performanceModes: [{ id: 'net', label: '净业绩' }, { id: 'cashPaid', label: '现金实付' }, { id: 'cashRefunded', label: '已退本金' }]
  };
}
module.exports = { viewData, filterRows, performanceData, metricDetailData, spendingData, memberRows };
