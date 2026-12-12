export function createPickupWorkspace({ api, esc, toast, refresh }) {
  let data, context, view = 'orders', page = 1, running = false;
  const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const filters = { start: today().slice(0, 7) + '-01', end: today(), pointId: '', area: '' };
  const select = (name, rows, selected = '', empty = '请选择') => `<select name="${name}"><option value="">${empty}</option>${rows.map(([id, label]) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>`;
  const table = (headers, rows) => `<div class="off-table-scroll" role="region" aria-label="商城自提记录，可左右滚动" tabindex="0"><table><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${headers.length}">暂无记录</td></tr>`}</tbody></table></div>`;
  const memberName = id => { const m = context.members.find(m => m.id === id); return m ? `${m.name} / ${m.memberId}` : id; };
  const pointName = id => data.points.find(p => p.id === id)?.name || id;
  const close = () => document.querySelector('#pickup-modal')?.close();
  function modal(title, body) {
    close(); document.querySelector('#pickup-modal')?.remove();
    document.body.insertAdjacentHTML('beforeend', `<dialog id="pickup-modal" class="off-modal"><div class="off-modal-head"><h2>${title}</h2><button class="button" data-pick-close aria-label="关闭">×</button></div><div id="pickup-error" class="notice red" hidden></div>${body}</dialog>`);
    document.querySelector('#pickup-modal').showModal();
  }
  function pointEditor(id) {
    const row = data.points.find(r => r.id === id) || { type: 'warehouse', status: 'normal' };
    modal(row.id ? '编辑自提点' : '新增自提点', `<form id="pickup-point-form" class="off-form" data-id="${esc(row.id || '')}"><label>自提点名称<input name="name" required maxlength="100" value="${esc(row.name || '')}"></label><label>类型${select('type', [['warehouse', '总仓'], ['store', '门店']], row.type)}</label><label>关联门店（门店类型必选）${select('storeId', context.stores.map(s => [s.id, s.name]), row.storeId)}</label><label>完整自提地址<input name="address" required maxlength="300" value="${esc(row.address || '')}"></label><label>联系电话<input name="phone" required maxlength="40" value="${esc(row.phone || '')}"></label><label>状态${select('status', [['normal', '已启用'], ['hidden', '已停用']], row.status)}</label><p>核销时记录实际地点与地址快照；已完成的提货记录保留原资料。停用后暂停该点核销。已有自提点不能更换类型或所属门店。</p><button class="button blue">保存自提点</button></form>`);
  }
  function orderEditor(id) {
    const row = data.orders.find(r => r.id === id); if (!row) return;
    modal('商城自提订单', `<strong>${esc(row.id)}</strong><p>${esc(memberName(row.memberId))} · ${row.areaName}</p><h3>${esc(row.productName)}</h3><p>共${row.quantity}件 · ¥${row.total} · ${row.stateName}</p><p>自提点：${esc(row.storeName)}</p>${row.paymentLabel ? `<p>${esc(row.paymentLabel)}</p>` : ''}<p>${esc(row.point?.address || '历史订单未绑定具体门店，请联系客户确认提货地点')}</p>${row.pickupContact ? `<p>提货人：${esc(row.pickupContact.name)} · ${esc(row.pickupContact.phone)}</p>` : ''}${(row.riskFlags || []).length ? `<p class="notice red">风控预警：该会员短时间内重复下单或提交同金额订单</p>` : ''}${row.reviewStatus === 'pending' ? `<form id="pickup-review-form" class="off-form" data-id="${esc(row.id)}"><p>该订单触发风控规则，支付前需人工审核。</p><button class="button blue">审核通过并放行支付</button></form>` : ''}${row.reviewStatus === 'approved' ? '<p>订单已审核通过</p>' : ''}${row.evidence?.signature ? `<p>顾客签字：<a href="${esc(row.evidence.signature.url)}" target="_blank">查看</a></p>` : ''}${row.evidence?.photo ? `<p>提货现场：<a href="${esc(row.evidence.photo.url)}" target="_blank">查看</a></p>` : ''}${row.redeemedAt ? `<p>核销时间 ${esc(new Date(row.redeemedAt).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }))} · ${esc(row.redeemedBy)}</p>` : ''}${row.canRedeem ? `<form id="pickup-redeem-form" class="off-form" data-id="${esc(row.id)}"><label>实际提货点（核销时记录）${select('pointId', data.points.filter(p => p.status === 'normal' && (p.type === 'warehouse' || context.stores.some(s => s.id === p.storeId && s.status === 'normal'))).map(p => [p.id, p.name]), row.point?.id || '')}</label><p>确认客户已领取本订单全部${row.quantity}件商品。整单只能核销一次。</p><label class="off-checkbox"><input type="checkbox" name="wholeOrder" required>已核对全部商品及数量，确认整单提货</label><button class="button blue">确认整单核销</button></form>` : ''}<p><a class="button" href="/api/admin/orders/${encodeURIComponent(row.id)}/evidence" target="_blank">导出订单 / 支付 / 提货凭证</a></p><p>核销仅确认提货，不重复发放付款奖励。付款及退款仍按原订单规则处理。</p>`);
  }
  async function render(workspace) {
    context = workspace; data = await api('pickup/workspace?' + new URLSearchParams(filters));
    const report = data.report;
    const cards = [[report.created, '本期下单', '按下单时间'], [report.redeemed, '本期整单核销', '按提货核销时间'], [report.pending, '当前待核销', '含以前下单的存量'], [report.refundsPending, '当前退款审核中', '暂停提货核销']].map(([m, title, note]) => `<div class="off-metric"><span>${title}</span><strong>${m.orders}<small>笔</small></strong><p>${m.quantity} 件商品</p><small>${note}</small></div>`).join('');
    const orders = data.orders, pages = Math.max(1, Math.ceil(orders.length / 10)); page = Math.max(1, Math.min(page, pages));
    const orderRows = orders.slice((page - 1) * 10, page * 10).map(r => `<tr><td>${esc(r.id)}<small>${esc(memberName(r.memberId))}</small></td><td>${r.areaName}<small>${esc(r.productName)}</small></td><td>${esc(r.storeName)}<small>${esc(r.point?.typeName || '')}</small></td><td>${r.quantity}</td><td>${r.stateName}</td><td>${r.redeemedAt ? esc(new Date(r.redeemedAt).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })) : '—'}<small>${esc(r.redeemedBy)}</small></td><td><button class="button" data-pick-order="${esc(r.id)}">查看 / 核销</button></td></tr>`).join('');
    const pointRows = data.points.map(p => `<tr><td>${esc(p.name)}</td><td>${p.type === 'warehouse' ? '总仓' : '门店'}</td><td>${esc(p.address)}<small>${esc(p.phone)}</small></td><td>${p.status === 'normal' ? '已启用' : '已停用'}</td><td><button class="button" data-pick-point="${esc(p.id)}">编辑</button></td></tr>`).join('');
    const staffRows = data.staff.map(s => `<tr><td>${esc(memberName(s.memberId))}</td><td>${esc(pointName(s.pointId))}</td><td>${s.status === 'normal' ? '已授权' : '已撤销'}</td><td><button class="button" data-pick-staff="${esc(s.id)}">${s.status === 'normal' ? '撤销授权' : '恢复授权'}</button></td></tr>`).join('');
    return `<section class="panel off-panel"><h2>自提核销（消费专区 / 特惠套餐 / 易货专区 / 好物优选 / 拼团中奖）</h2><p>下单时必须选择具体自提门店并填写提货人手机号 → 付款或中奖后取得核销码 → 到所选门店整单提货，核销时上传签字或现场照片留档。选「快递配送」的订单继续使用物流流程。</p><div class="off-periods">${[['orders', '自提订单与报表'], ['points', '自提点管理'], ['staff', '自提核销人员']].map(([id, name]) => `<button class="button ${view === id ? 'blue' : ''}" data-pick-view="${id}">${name}</button>`).join('')}</div>${view === 'orders' ? `<form id="pickup-report-form" class="off-filter"><label>开始日期<input type="date" name="start" required value="${filters.start}"></label><label>结束日期<input type="date" name="end" required max="${today()}" value="${filters.end}"></label><label>实际提货点${select('pointId', data.points.map(p => [p.id, p.name]), filters.pointId, '全部自提点')}</label><label>来源${select('area', [['savings', '消费专区'], ['gifts', '特惠套餐'], ['barter', '易货专区'], ['benefits', '好物优选'], ['group', '拼团中奖']], filters.area, '全部来源')}</label><button class="button blue">查询统计</button></form><p>地点筛选仅统计已记录实际提货点的订单；待提货订单请在“全部自提点”查看。</p><div class="off-metrics pickup-metrics">${cards}</div><h3>自提订单（按实际提货地点与来源筛选，不限下单日期）</h3>${table(['订单 / 会员', '来源 / 商品', '实际提货点', '件数', '状态', '核销时间 / 方式', '操作'], orderRows)}<div class="off-pagination"><span>共${orders.length}笔 · 第${page}/${pages}页</span><button class="button" data-pick-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button><button class="button" data-pick-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button></div>` : view === 'points' ? `<button class="button blue" data-pick-point="new">新增自提点</button><p>平台统一维护总仓及门店地址，不自动植入仓库或赋予核销权限。</p>${table(['自提点', '类型', '地址 / 电话', '状态', '操作'], pointRows)}` : `<p>该授权用于消费专区、特惠套餐、易货专区、好物优选与拼团中奖自提；与门店商品授权分开维护。</p><form id="pickup-staff-form" class="off-filter"><label>核销会员${select('memberId', context.members.map(m => [m.id, m.name + ' / ' + m.memberId]))}</label><label>授权自提点${select('pointId', data.points.map(p => [p.id, p.name]))}</label><button class="button blue">添加 / 恢复自提授权</button></form>${table(['核销会员', '授权自提点', '状态', '操作'], staffRows)}`}</section>`;
  }
  async function perform(fn) {
    if (running) return; running = true;
    try { await fn(); close(); toast('已保存商城自提记录'); await refresh(); }
    catch (error) { const target = document.querySelector('#pickup-error'); if (target) { target.hidden = false; target.textContent = error.message; } else toast(error.message); }
    finally { running = false; }
  }
  window.addEventListener('hashchange', close);
  document.addEventListener('click', event => {
    const b = event.target.closest('button'); if (!b || b.disabled || !data) return;
    if (b.hasAttribute('data-pick-close')) close();
    if (b.dataset.pickView) { view = b.dataset.pickView; refresh(); }
    if (b.dataset.pickPoint) pointEditor(b.dataset.pickPoint);
    if (b.dataset.pickOrder) orderEditor(b.dataset.pickOrder);
    if (b.dataset.pickPage) { page = Number(b.dataset.pickPage); refresh(); }
    if (b.dataset.pickStaff) { const row = data.staff.find(r => r.id === b.dataset.pickStaff); perform(() => api('pickup/staff', 'POST', { ...row, status: row.status === 'normal' ? 'hidden' : 'normal' })); }
  });
  document.addEventListener('submit', event => {
    const form = event.target; if (!form.id.startsWith('pickup-')) return; event.preventDefault();
    const input = Object.fromEntries(new FormData(form)), id = form.dataset.id;
    perform(async () => {
      if (form.id === 'pickup-report-form') { const next = { ...filters, ...input }; await api('pickup/workspace?' + new URLSearchParams(next)); Object.assign(filters, next); page = 1; return; }
      if (form.id === 'pickup-point-form') { const row = data.points.find(r => r.id === id); return api('pickup/points' + (id ? '/' + id : ''), id ? 'PUT' : 'POST', { ...input, version: row?.version }); }
      if (form.id === 'pickup-staff-form') { const row = data.staff.find(r => r.memberId === input.memberId && r.pointId === input.pointId); return api('pickup/staff', 'POST', { ...input, status: 'normal', version: row?.version || 0 }); }
      if (form.id === 'pickup-review-form') return api('orders/' + encodeURIComponent(id) + '/review', 'POST', { approve: true });
      const row = data.orders.find(r => r.id === id);
      return api('pickup/orders/' + id + '/redeem', 'POST', { ...input, wholeOrder: input.wholeOrder === 'on', updatedAt: row.updatedAt });
    });
  });
  return { render };
}
