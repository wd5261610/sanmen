export function createOfflineFinance({ api, esc, toast, refresh }) {
  let data, localDemo = false, busy = false;
  const filters = { storeId: '', book: '' };
  const money = n => ((n || 0) / 100).toFixed(2);
  const date = value => value ? new Date(value).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '—';
  const statuses = { waiting: '核销后等待期', configuration_missing: '下单时结算规则未配置', credited: '已结算入账', requested: '待审核', approved: '审核通过 · 待打款', rejected: '已驳回', simulation_paid: '演示完成 · 未真实打款', not_needed: '无现金部分', simulation_no_payout: '演示记账 · 无真实资金', provider_unconfigured: '第三方支付待接入' };
  const state = value => esc(statuses[value] || value);
  const table = (head, rows) => `<div class="off-table-scroll"><table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('') || `<tr><td colspan="${head.length}" class="off-empty">暂无记录</td></tr>`}</tbody></table></div>`;
  const cell = value => `<td>${esc(value ?? '—')}</td>`;
  const book = r => r.book === 'simulation' ? '演示账' : '消费券结算实账';
  const owner = id => data.members?.find(m => m.id === id)?.name || id || '未绑定';
  const actionButton = (row, action, label) => `<button class="button compact" data-off-finance-action="${action}" data-id="${esc(row.id)}">${label}</button>`;
  const options = (rows, selected, empty) => `<option value="">${empty}</option>` + rows.map(([id, name]) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(name)}</option>`).join('');
  function modal(row, action) {
    const old = document.querySelector('#off-finance-modal'); old?.remove();
    const dialog = document.createElement('dialog'); dialog.id = 'off-finance-modal'; dialog.className = 'off-modal';
    const title = { approve: '审核通过，等待打款', reject: '驳回并释放冻结', 'complete-simulation': '完成演示提现（不转账）' }[action];
    dialog.innerHTML = `<div class="off-section"><h2>${title}</h2><button type="button" class="button" data-off-finance-close>关闭</button></div><p>${esc(row.storeName)} · ${book(row)} · ¥${money(row.amountCents)}</p><p>${esc(row.payeeName)} · ${esc(row.bankName)} · ${esc(row.maskedAccount)}</p><form id="off-finance-action-form" class="off-form" data-id="${esc(row.id)}" data-action="${action}"><label>审核说明<textarea name="reason" required maxlength="500"></textarea></label>${action === 'complete-simulation' ? '<label>演示凭据编号<input name="reference" required maxlength="200"></label><label><input type="checkbox" name="confirmSimulation" required>确认只完成本地演示，不代表真实付款</label>' : ''}<p class="error" id="off-finance-error" role="alert"></p><button class="button blue">确认</button></form>`;
    document.body.append(dialog); dialog.showModal();
  }
  async function render(workspace) {
    localDemo = workspace.localRecordingAvailable;
    data = await api('offline/finance?' + new URLSearchParams(filters)); data.members = workspace.members;
    const real = data.accounts.filter(a => a.book === 'live'), demo = data.accounts.filter(a => a.book === 'simulation');
    const totals = rows => ['availableCents', 'frozenCents', 'debtCents'].map(k => rows.reduce((sum, r) => sum + r[k], 0));
    const cards = (rows, title) => `<section class="panel off-panel"><h2>${title}</h2><div class="off-funds">${totals(rows).map((n, i) => `<div><h3>${['消费券净额可提现', '提现冻结', '待补服务费'][i]}</h3><strong>¥${money(n)}</strong></div>`).join('')}</div></section>`;
    return `<section class="panel off-panel"><h2>结算设置与渠道</h2><p>基数仅含现金＋消费券；抵扣券不参与。总服务费从消费券结算款扣，不足结转待补；赠券由平台承担。</p><div class="notice amber">${esc(data.provider.notice)}。现金沉淀规则将在选定渠道后确定，不计入可提现余额。</div><form id="off-finance-settings" class="off-filter"><label>自动结算<select name="enabled"><option value="false" ${!data.settings.enabled ? 'selected' : ''}>暂不启用</option><option value="true" ${data.settings.enabled ? 'selected' : ''}>启用新订单结算</option></select></label><label>核销后统一等待天数<input name="waitDays" type="number" min="1" max="3650" step="1" value="${esc(data.settings.waitDays ?? '')}" placeholder="由平台填写"></label><button class="button blue">保存结算设置</button><button type="button" class="button" data-off-finance-run>检查已到期记录</button></form><p>配置仅用于之后的新订单，旧单不自动补结算；缺配置订单单独标记。${esc(data.localCashNotice)}</p></section><form id="off-finance-filter" class="off-filter"><label>门店<select name="storeId">${options(data.stores.map(s => [s.id, s.name]), filters.storeId, '全部门店')}</select></label><label>账目<select name="book">${options([['live', '消费券结算实账'], ['simulation', '演示账']], filters.book, '全部账目')}</select></label><button class="button blue">查询</button><button type="button" class="button" data-off-finance-export>导出结算明细</button></form>${cards(real, '消费券结算资金')}${cards(demo, '演示资金 · 不可真实打款')}<section class="panel off-panel"><h2>商家账户与服务费</h2>${table(['门店 / 店主', '账目', '可提现', '冻结', '累计应收服务费', '累计已扣', '待补服务费'], data.accounts.map(a => `<tr><td>${esc(a.storeName)}<small>${esc(owner(a.ownerMemberId))}</small></td>${[book(a), money(a.availableCents), money(a.frozenCents), money(a.feeAssessedCents), money(a.feeCollectedCents), money(a.debtCents)].map(cell).join('')}</tr>`))}</section><section class="panel off-panel"><h2>结算明细</h2>${table(['订单 / 门店', '账目', '现金', '抵扣券（排除）', '消费券', '结算基数', '费率', '总服务费', '本次扣费 / 净额', '待补变化', '到期 / 入账', '状态'], data.settlements.map(r => `<tr><td>${esc(r.orderId)}<small>${esc(r.storeName)} · ${esc(r.productName)}</small></td>${[book(r), money(r.cashCents), money(r.electronicExcludedCents), money(r.consumptionCents), money(r.baseCents), r.feeBps === null ? '待配置' : r.feeBps / 100 + '%', r.feeCents === null ? '待配置' : money(r.feeCents), r.status === 'credited' ? money(r.collectedCents) + ' / ' + money(r.netCents) : '未入账', r.status === 'credited' ? money(r.debtBeforeCents) + ' → ' + money(r.debtAfterCents) : '—', date(r.dueAt) + ' / ' + date(r.creditedAt)].map(cell).join('')}<td>${state(r.status)}</td></tr>`))}</section><section class="panel off-panel"><h2>第三方现金结算</h2><p>现金只显示渠道状态，不增加商家可提现余额；未接入前不会模拟真实自动打款。</p>${table(['订单', '门店', '现金金额', '渠道状态'], data.settlements.filter(r => r.cashCents > 0).map(r => `<tr>${[r.orderId, r.storeName, money(r.cashCents)].map(cell).join('')}<td>${state(r.cashStatus)}</td></tr>`))}</section><section class="panel off-panel"><h2>商家提现审核</h2><p>审核通过后仍是待打款；支付接口未接入时不能标记真实付款成功。</p>${table(['申请 / 门店', '账目 / 会员', '申请金额', '收款资料', '状态', '操作'], data.withdrawals.map(r => `<tr><td>${esc(r.id)}<small>${esc(r.storeName)}</small></td><td>${book(r)}<small>${esc(owner(r.ownerMemberId))}</small></td><td>¥${money(r.amountCents)}</td><td>${esc(r.payeeName)}<small>${esc(r.bankName)} / ${esc(r.maskedAccount)}</small></td><td>${state(r.status)}<small>${esc(r.reference || '')}</small></td><td>${r.status === 'requested' ? actionButton(r, 'approve', '审核通过') : ''}${['requested', 'approved'].includes(r.status) ? actionButton(r, 'reject', '驳回') : ''}${r.status === 'approved' ? r.book === 'simulation' && localDemo ? actionButton(r, 'complete-simulation', '完成演示（不转账）') : '<button class="button" disabled>打款接口待接入</button>' : ''}</td></tr>`))}</section>`;
  }
  async function perform(fn) { if (busy) return; busy = true; try { await fn(); } catch (e) { const error = document.querySelector('#off-finance-error'); if (error) error.textContent = e.message; else toast(e.message); } finally { busy = false; } }
  document.addEventListener('submit', e => {
    if (!['off-finance-settings', 'off-finance-filter', 'off-finance-action-form'].includes(e.target.id)) return;
    e.preventDefault(); const form = e.target, values = Object.fromEntries(new FormData(form));
    perform(async () => {
      if (form.id === 'off-finance-filter') Object.assign(filters, values);
      else if (form.id === 'off-finance-settings') await api('offline/finance-settings', 'PUT', { enabled: values.enabled === 'true', waitDays: values.waitDays, revision: data.settings.revision });
      else { const row = data.withdrawals.find(r => r.id === form.dataset.id); await api('offline/merchant-withdrawals/' + row.id + '/' + form.dataset.action, 'POST', { ...values, version: row.version, confirmSimulation: values.confirmSimulation === 'on' }); document.querySelector('#off-finance-modal')?.close(); }
      toast('已保存'); await refresh();
    });
  });
  document.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.hasAttribute('data-off-finance-close')) document.querySelector('#off-finance-modal')?.close();
    if (b.dataset.offFinanceAction) modal(data.withdrawals.find(r => r.id === b.dataset.id), b.dataset.offFinanceAction);
    if (b.hasAttribute('data-off-finance-run')) perform(async () => { const r = await api('offline/finance-run', 'POST', {}); toast(`已入账${r.settled}笔，待处理${r.errors.length}笔`); await refresh(); });
    if (b.hasAttribute('data-off-finance-export')) {
      const headers = ['订单', '门店', '账目', '现金', '抵扣券不结算', '消费券', '基数', '服务费', '已扣', '净额', '剩余待补', '状态'];
      const rows = data.settlements.map(r => [r.orderId, r.storeName, book(r), money(r.cashCents), money(r.electronicExcludedCents), money(r.consumptionCents), money(r.baseCents), r.feeCents === null ? '' : money(r.feeCents), money(r.collectedCents), money(r.netCents), money(r.debtAfterCents), statuses[r.status]]);
      const csv = '\ufeff' + [headers, ...rows].map(row => row.map(value => { const text = String(value ?? ''); return '"' + (/^[=+\-@\t\r]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"'; }).join(',')).join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), a = document.createElement('a'); a.href = url; a.download = '门店结算明细.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });
  window.addEventListener('hashchange', () => document.querySelector('#off-finance-modal')?.close());
  return { render };
}
