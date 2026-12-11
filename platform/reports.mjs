/**
 * 营业报表页。
 *
 * 展示上刻意把「现金」和「券」分成两栏，并且合计行只加现金：
 * 易货与拼团按规则不产生现金，若把券金额并进营业额，
 * 会得到一个既不能对账、也不代表收入的数字。
 */
export function createReportsPage({ api, esc, toast, refresh }) {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  let period = 'day', date = today, area = '', current = null, loading = false;

  const periods = [['day', '日报'], ['month', '月报'], ['quarter', '季报']];
  /** 分 → 元 */
  const yuan = cents => cents == null ? '—' : (Number(cents) / 100).toFixed(2);
  /** 券 units（万分之一元）→ 元 */
  const units = value => value == null ? '—' : (Number(value) / 10000).toFixed(2);
  const percent = value => value == null ? '<span class="muted">—</span>'
    : `<span class="${value >= 0 ? 'up' : 'down'}">${value >= 0 ? '+' : ''}${value}%</span>`;
  const dash = value => Number(value) ? value : '<span class="muted">0</span>';

  function periodLabel() { return (periods.find(([key]) => key === period) || [, '日报'])[1]; }

  function statsCards(data) {
    const t = data.total;
    const cards = [
      ['净现金', '¥' + yuan(t.netCashCents), '渠道实收扣掉退款，可与商户账单核对'],
      ['渠道实收', '¥' + yuan(t.cashCents), '只算真实在线收款，本地记账不计'],
      ['退款支出', '¥' + yuan(t.refundCashCents), '按退款完成日冲减'],
      ['券抵扣', '¥' + units(t.electronicUnits + t.consumptionUnits), '权益流转，不是收入'],
    ];
    return `<div class="stats">${cards.map(([title, value, note]) => `<div class="stat"><strong>${esc(value)}</strong><span>${esc(title)}</span><small>${esc(note)}</small></div>`).join('')}</div>`;
  }

  function compareRow(data) {
    if (!data.compare) return '';
    const c = data.compare;
    return `<div class="notice">与 ${esc(c.previous.from)} 至 ${esc(c.previous.to)} 相比：
      净现金 ${percent(c.netCashCents)}、渠道实收 ${percent(c.cashCents)}、支付单数 ${percent(c.paidOrders)}</div>`;
  }

  function areaTable(data) {
    const head = ['板块', '支付单', '渠道实收', '退款', '净现金', '券抵扣', '毛利', '订单数', '待履约'];
    const rows = data.areas.map(row => {
      const active = area === row.key ? ' class="is-active"' : '';
      const pending = [row.pendingShip ? row.pendingShip + ' 待发货' : '', row.pendingReceive ? row.pendingReceive + ' 待收货' : '', row.pendingRedeem ? row.pendingRedeem + ' 待核销' : '', row.aftersales ? row.aftersales + ' 售后中' : ''].filter(Boolean).join(' · ') || '—';
      const gross = row.grossCashCents == null
        ? '<span class="muted">无成本数据</span>'
        : '¥ ' + yuan(row.grossCashCents) + `<small class="muted">覆盖 ${row.costCoverage}%</small>`;
      return `<tr${active} data-report-area="${esc(row.key)}">
        <td><button class="row-link" data-report-area="${esc(row.key)}">${esc(row.name)}</button><small class="muted">${esc(row.note)}</small></td>
        <td>${dash(row.paidOrders)}</td>
        <td>${row.flow === 'units' ? '<span class="muted">无现金</span>' : '¥ ' + yuan(row.cashCents)}</td>
        <td>${row.refundCashCents ? '¥ ' + yuan(row.refundCashCents) : '<span class="muted">—</span>'}</td>
        <td>${row.flow === 'units' ? '<span class="muted">—</span>' : '<strong>¥ ' + yuan(row.netCashCents) + '</strong>'}</td>
        <td>${units(row.electronicUnits + row.consumptionUnits)}</td>
        <td>${gross}</td>
        <td>${dash(row.quantity)}</td>
        <td>${esc(pending)}</td>
      </tr>`;
    }).join('');
    const t = data.total;
    const totalGross = t.grossCashCents == null
      ? '<span class="muted">无成本数据</span>'
      : '¥ ' + yuan(t.grossCashCents) + `<small class="muted">覆盖 ${t.costCoverage}%</small>`;
    return `<div class="table-wrap"><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows}
      <tr class="report-total"><td><strong>合计</strong><small class="muted">只累加现金列</small></td><td>${t.paidOrders}</td><td><strong>¥ ${yuan(t.cashCents)}</strong></td><td>¥ ${yuan(t.refundCashCents)}</td><td><strong>¥ ${yuan(t.netCashCents)}</strong></td><td>${units(t.electronicUnits + t.consumptionUnits)}<small class="muted">（不计入现金）</small></td><td>${totalGross}</td><td>${t.quantity}</td><td>${t.members} 位会员</td></tr>
    </tbody></table></div>`;
  }

  function trend(data) {
    if (!data.buckets.length) return '';
    const max = Math.max(1, ...data.buckets.map(bin => bin.cashCents));
    const bars = data.buckets.map(bin => {
      const width = Math.round(bin.cashCents / max * 100);
      return `<div class="gv-trend-row"><span>${esc(bin.label)}</span><div><i style="width:${width}%"></i></div><b>${bin.cashCents ? '¥ ' + yuan(bin.cashCents) : '—'}</b></div>`;
    }).join('');
    return `<section class="panel"><div class="panel-header">现金分布<small>${period === 'day' ? '每 3 小时' : period === 'month' ? '按日' : '按月'}</small></div><div class="gv-trend">${bars}</div></section>`;
  }

  function retention(data) {
    const r = data.retention;
    if (!r || !r.count) return '';
    return `<section class="panel"><div class="panel-header">好物优选分账<small>让利与留存，独立于营业额</small></div>
      <div class="detail-grid" style="padding:20px">
        <div class="detail-field"><label>成交笔数</label><div>${r.count}</div></div>
        <div class="detail-field"><label>销售额</label><div>¥ ${yuan(r.saleCents)}</div></div>
        <div class="detail-field"><label>让利总额</label><div>¥ ${yuan(r.rebateCents)}</div></div>
        <div class="detail-field"><label>平台留存</label><div>¥ ${yuan(r.retentionCents)}</div></div>
      </div></section>`;
  }

  function drillSection(data) {
    const drill = data.drill;
    if (!drill) return '';
    const max = Math.max(1, ...drill.buckets.map(bin => bin.cashCents));
    const bars = drill.buckets.map(bin => {
      const width = Math.round(bin.cashCents / max * 100);
      const label = bin.cashCents ? '¥ ' + yuan(bin.cashCents) : (bin.orders ? bin.orders + ' 单' : '—');
      return `<div style="display:flex;align-items:center;gap:10px;padding:4px 0;font-size:13px">
        <span style="width:54px;color:#7b8794">${esc(bin.label)}</span>
        <div style="flex:1;background:#eef3f8;height:8px;border-radius:4px;overflow:hidden"><i style="display:block;height:100%;width:${width}%;background:#3c8dbc"></i></div>
        <b style="width:96px;text-align:right">${esc(label)}</b></div>`;
    }).join('') || '<div class="empty">该时段没有数据</div>';
    const products = drill.products.length
      ? `<div class="table-wrap"><table><thead><tr><th>商品</th><th>数量</th><th>金额</th></tr></thead><tbody>${drill.products.map(item => `<tr><td>${esc(item.name)}</td><td>${item.quantity}</td><td>¥ ${yuan(item.subtotalCents)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty"><span>▤</span>该区间没有成交商品</div>';
    return `<section class="panel blue-line"><div class="panel-header">${esc(drill.name)} · 板块概况<small>${drill.bucket} 笔订单 / ${drill.quantity} 件商品</small></div>
      <div class="split">
        <div style="padding:12px 20px"><h3 class="section-title">商品排行</h3>${products}</div>
        <div style="padding:12px 20px"><h3 class="section-title">时段分布</h3>${bars}</div>
      </div></section>`;
  }

  function detailTable(data) {
    const row = data.areas.find(item => item.key === area);
    if (!row || !row.detail) return '';
    if (!row.detail.length) return `<section class="panel"><div class="panel-header">${esc(row.name)} · 明细</div><div class="empty"><span>▤</span>该区间没有${esc(row.name)}的已支付订单</div></section>`;
    const body = row.detail.map(order => `<tr>
      <td><code>${esc(order.id)}</code></td>
      <td>${esc(order.memberName || order.memberId || '—')}</td>
      <td>${esc(new Date(order.paidAt).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }))}</td>
      <td>¥ ${yuan(order.totalCents)}</td>
      <td>${order.cashCents ? '¥ ' + yuan(order.cashCents) : '<span class="muted">—</span>'}</td>
      <td>${units(order.electronicUnits + order.consumptionUnits)}</td>
      <td>${esc((order.items || []).map(item => item.name + '×' + item.quantity).join('、') || '—')}</td>
    </tr>`).join('');
    return `<section class="panel"><div class="panel-header">${esc(row.name)} · 订单明细<small>共 ${row.detail.length} 笔</small></div>
      <div class="table-wrap"><table><thead><tr><th>订单号</th><th>会员</th><th>支付时间</th><th>订单金额</th><th>现金</th><th>券抵扣</th><th>商品</th></tr></thead><tbody>${body}</tbody></table></div></section>`;
  }

  document.addEventListener('submit', event => {
    if (event.target.id !== 'report-filter') return;
    event.preventDefault();
    const data = new FormData(event.target);
    period = String(data.get('period') || 'day');
    date = String(data.get('date') || today);
    area = '';
    refresh();
  });

  document.addEventListener('click', async event => {
    const drill = event.target.closest('[data-report-area]');
    if (drill) {
      const key = drill.getAttribute('data-report-area');
      area = area === key ? '' : key;
      return refresh();
    }
    const button = event.target.closest('[data-report-export]');
    if (!button || !current) return;
    const [head, ...rows] = [
      ['板块', '支付单数', '渠道实收(元)', '退款(元)', '净现金(元)', '券抵扣(元)', '毛利(元)', '成本覆盖率(%)', '商品件数', '会员数'],
      ...current.areas.map(row => [row.name, row.paidOrders, row.flow === 'units' ? 0 : yuan(row.cashCents), yuan(row.refundCashCents), row.flow === 'units' ? 0 : yuan(row.netCashCents), units(row.electronicUnits + row.consumptionUnits), row.grossCashCents == null ? '无成本数据' : yuan(row.grossCashCents), row.costCoverage ?? '', row.quantity, row.members]),
      ['合计', current.total.paidOrders, yuan(current.total.cashCents), yuan(current.total.refundCashCents), yuan(current.total.netCashCents), units(current.total.electronicUnits + current.total.consumptionUnits), current.total.grossCashCents == null ? '无成本数据' : yuan(current.total.grossCashCents), current.total.costCoverage ?? '', current.total.quantity, current.total.members],
    ];
    const csv = [head, ...rows].map(line => line.map(value => '"' + String(value).replace(/"/g, '""') + '"').join(',')).join('\r\n');
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = `营业报表-${periodLabel()}-${current.from}-${current.to}.csv`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  return {
    async render() {
      if (loading) return '<div class="notice">报表加载中…</div>';
      loading = true;
      try {
        const params = new URLSearchParams({ period, date });
        if (area) params.set('area', area);
        const data = await api('business-reports?' + params);
        current = data;
        return `<div class="page-heading"><div><h1>营业报表</h1><p>六个板块的当日经营数据，现金与券分开统计。</p></div><button class="button blue" data-report-export>↓ 导出当前${periodLabel()}</button></div>
          <div class="notice amber">现金层可与渠道账单核对；易货专区与渔家乐抽奖按规则不产生现金，现金列恒为 0。两者不可相加。</div>
          <form id="report-filter" class="filters">
            <label>报表周期<select name="period">${periods.map(([key, label]) => `<option value="${key}" ${period === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
            <label>选择日期<input name="date" type="date" value="${esc(date)}" max="${esc(today)}"></label>
            <button class="button blue" type="submit">查看</button>
            <span class="source-count">${esc(data.from)} 至 ${esc(data.to)}${data.ended ? '' : ' · 本期未结束，数字会继续变化'}</span>
          </form>
          ${statsCards(data)}
          ${compareRow(data)}
          <section class="panel blue-line"><div class="panel-header">板块对比<small>点击板块查看订单明细</small></div>${areaTable(data)}</section>
          ${trend(data)}
          ${retention(data)}
          ${drillSection(data)}
          ${detailTable(data)}
          <div class="notice">${data.notes.map(note => esc(note)).join('<br>')}</div>`;
      } catch (error) {
        return `<div class="notice error">${esc(error.message)} <button class="button" data-refresh>重试</button></div>`;
      } finally {
        loading = false;
      }
    },
  };
}
