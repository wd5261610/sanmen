/**
 * 后台「特惠套餐 · 核销对账与账号」。
 *
 * 为什么单独一页而不走通用表格：
 *   - 核销点与套餐模板是普通资料，走通用表格够用（schema 里的 packageVenues / packageTemplates）；
 *   - 但**合作方账号**要回显一次初始密码、**核销对账**要按次数×单价算钱、**结算单**要能打印给财务，
 *     通用表格一个也表达不了。
 *
 * 结算口径：合作方按核销次数结算，不是订单金额分成。所以这里的「应结金额」= 次数 × 场所单价。
 */
const $ = selector => document.querySelector(selector);

const settleStatusClass = status => ({ draft: 'pending', confirmed: 'normal', paid: 'normal', void: 'hidden' }[status] || '');
const settleStatusName = status => ({ draft: '草稿', confirmed: '已确认', paid: '已付款', void: '已作废' }[status] || status);

export function createPackageConsole({ api, esc, toast }) {
  const call = (url, method = 'GET', data) => api(url, method, data, 'platform');
  const state = { tab: 'report', start: '', end: '', venues: [], accounts: [], issued: null, settlements: [], summary: null, bill: null, batch: null };

  const money = cents => '¥ ' + (Number(cents || 0) / 100).toFixed(2);
  const day = value => String(value || '').slice(0, 10);
  const clock = value => String(value || '').replace('T', ' ').slice(0, 16);
  const today = () => new Date().toLocaleDateString('sv-SE');
  const monthStart = () => today().slice(0, 7) + '-01';

  function reportHTML(report) {
    const totals = report.totals || {};
    const cards = [
      ['权益包', totals.bundles || 0, '按商品行计，一单多款算多个'],
      ['旅游券', totals.tickets || 0, '模板张数 × 件数'],
      ['本期核销', totals.redeemedUnits || 0, '次数（含分次核销）'],
      ['未核余额', totals.outstandingUnits || 0, '还没消费的次数'],
      ['已作废', totals.expiredUnits || 0, '到期未使用'],
      ['到期提醒', totals.reminders || 0, '其中待人工补 ' + (totals.remindersInApp || 0) + ' 条']
    ];
    const rows = (report.venues || []).map(row => `<tr>
      <td><span class="item-name">${esc(row.name)}</span><span class="item-id">${esc(row.typeName)}</span></td>
      <td>${esc(row.allowedKinds || '按场所类型默认')}</td>
      <td>${row.count}</td>
      <td>${(row.byKind || []).length ? row.byKind.map(k => esc(k.kindName) + ' ' + k.count + ' 次 · ' + money(k.amountCents)).join('<br>') : '<span class="muted">—</span>'}</td>
      <td><strong class="money">${money(row.amountCents)}</strong></td>
    </tr>`).join('');
    const recent = (report.recent || []).map(row => `<tr>
      <td>${esc(clock(row.at))}</td>
      <td>${esc(row.venueName)}</td>
      <td>${esc(row.kindName)}</td>
      <td>${row.qty}</td>
      <td><span class="item-id">${esc(row.orderId)}</span></td>
    </tr>`).join('');
    const reminders = (report.reminders || []).map(row => `<tr>
      <td>${esc(row.productName)}</td>
      <td>${row.daysLeft} 天</td>
      <td>${row.remaining} 次</td>
      <td>${esc(day(row.expireAt))}</td>
      <td><span class="badge ${row.status === 'sent' ? 'normal' : 'pending'}">${row.status === 'sent' ? '微信已送达' : '仅站内提醒'}</span></td>
      <td>${esc(row.reason || '')}</td>
    </tr>`).join('');
    return `<div class="stats-grid">${cards.map(([label, value, sub]) => `<div class="stat-card"><span class="stat-label">${esc(label)}</span><div class="stat-number">${value}</div><span class="stat-sub">${esc(sub)}</span></div>`).join('')}</div>
      <section class="panel"><div class="panel-title">按核销点结算<small>${esc(report.start)} 至 ${esc(report.end)}</small></div>
        <div class="info-bar">合作方按核销次数结算：应结金额 = 各项核销次数 × 该项单价。单价优先取套餐模板明细里配的价（不同套餐可以不同），没配才回落核销点的缺省价；正式出单到「结算单」页。</div>
        ${rows ? `<div class="table-wrap"><table><thead><tr><th>核销点</th><th>可核权益</th><th>核销次数</th><th>各权益次数 / 小计</th><th>应结金额</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">还没有核销点，先到「核销点」新增</div>'}
      </section>
      <section class="panel"><div class="panel-title">到期提醒（提前 30 天）<small>最近 100 条</small></div>
        ${reminders ? `<div class="table-wrap"><table><thead><tr><th>套餐</th><th>剩余天数</th><th>剩余次数</th><th>到期日</th><th>送达情况</th><th>说明</th></tr></thead><tbody>${reminders}</tbody></table></div>` : '<div class="empty">还没有临近到期的权益包</div>'}
        <div class="info-bar">订阅消息模板没配、或会员没授权时，只落站内提醒（会员打开小程序能看到横幅）。这类名单请运营按上表人工补一遍。</div>
      </section>
      <section class="panel"><div class="panel-title">最近核销流水<small>最多 100 条</small></div>
        ${recent ? `<div class="table-wrap"><table><thead><tr><th>时间</th><th>核销点</th><th>权益</th><th>次数</th><th>订单</th></tr></thead><tbody>${recent}</tbody></table></div>` : '<div class="empty">本期还没有核销记录</div>'}
      </section>`;
  }

  /** 批量出单的结果：生成了哪几张、跳过哪几家——跳过原因要写清楚，否则运营会以为系统漏了一家 */
  function batchHTML(batch) {
    const created = (batch.created || []).map(row => `<tr><td><span class="item-name">${esc(row.no)}</span></td><td>${esc(row.venueName)}</td><td>${row.count}</td><td>${money(row.amountCents)}</td></tr>`).join('');
    const skipped = (batch.skipped || []).map(row => `<tr><td>${esc(row.venueName)}</td><td class="muted">${esc(row.reason)}</td></tr>`).join('');
    return `<section class="panel">
      <div class="panel-title">一键出单结果<small>${esc(batch.start)} 至 ${esc(batch.end)}</small></div>
      <div class="info-bar">本次生成 <strong>${(batch.created || []).length}</strong> 张草稿，合计 <strong>${money(batch.totalAmountCents)}</strong>；跳过 ${(batch.skipped || []).length} 家。草稿要逐张核对后再确认，确认之后才会进「待付款」。</div>
      ${created ? `<div class="table-wrap"><table><thead><tr><th>单号</th><th>核销点</th><th>次数</th><th>金额</th></tr></thead><tbody>${created}</tbody></table></div>` : ''}
      ${skipped ? `<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>跳过的核销点</th><th>原因</th></tr></thead><tbody>${skipped}</tbody></table></div>` : ''}
      <div style="padding:10px 0 0"><button data-batch-dismiss="1">知道了</button></div>
    </section>`;
  }

  function settlementHTML() {
    const summary = state.summary || {};
    const cards = [
      ['待确认草稿', summary.draft || 0, '生成后先核对再确认'],
      ['已确认待付', summary.confirmed || 0, '确认后即可付款'],
      ['未付金额', money(summary.unpaidCents), '草稿 + 已确认'],
      ['已付金额', money(summary.paidCents), '本期累计']
    ];
    const venueOptions = state.venues.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('');
    const rows = state.settlements.map(row => `<tr>
      <td><span class="item-name">${esc(row.no)}</span></td>
      <td>${esc(row.venueName)}</td>
      <td>${esc(row.start)} 至 ${esc(row.end)}</td>
      <td>${row.count}</td>
      <td>${row.priceCents === null || row.priceCents === undefined ? '<span class="muted">按项</span>' : money(row.priceCents)}</td>
      <td><strong class="money">${money(row.amountCents)}</strong></td>
      <td><span class="badge ${settleStatusClass(row.status)}">${esc(row.statusName)}</span></td>
      <td><div class="row-actions">
        <button data-bill-open="${esc(row.id)}">查看 / 打印</button>
        ${row.status === 'draft' ? `<button data-bill-act="${esc(row.id)}" data-act="confirm">确认</button>` : ''}
        ${row.status === 'confirmed' ? `<button class="primary" data-bill-act="${esc(row.id)}" data-act="paid">标记已付款</button>` : ''}
        ${row.status === 'draft' || row.status === 'confirmed' ? `<button class="danger" data-bill-act="${esc(row.id)}" data-act="void">作废</button>` : ''}
      </div></td>
    </tr>`).join('');
    return `<div class="stats-grid">${cards.map(([label, value, sub]) => `<div class="stat-card"><span class="stat-label">${esc(label)}</span><div class="stat-number">${value}</div><span class="stat-sub">${esc(sub)}</span></div>`).join('')}</div>
      ${state.batch ? batchHTML(state.batch) : ''}
      <section class="panel form-card"><div class="panel-title">生成结算单</div>
        <p class="muted" style="font-size:12px">按核销点 + 周期汇总「还没结算过的核销次数」。同一笔核销不会重复计费；单价按生成时的配置快照，事后调价不影响已出的单。也可以一键给所有核销点各出一张——已出过单的点和本期没有核销的点会自动跳过。</p>
        <form id="pkg-settle-form"><div class="form-grid">
          <label class="field">核销点<select name="venueId" required>${venueOptions || '<option value="">（还没有核销点）</option>'}</select></label>
          <label class="field">开始日期<input type="date" name="start" value="${esc(monthStart())}" required></label>
          <label class="field">结束日期<input type="date" name="end" value="${esc(today())}" required></label>
          <label class="field">备注<input name="note" maxlength="200" placeholder="如：2026 年 11 月上半月"></label>
        </div><div class="form-actions">
          <button class="button primary" type="submit" ${venueOptions ? '' : 'disabled'}>生成这一张</button>
          <button class="button" type="button" data-settle-all="1" ${venueOptions ? '' : 'disabled'}>一键给所有核销点出单</button>
        </div></form>
      </section>
      <section class="panel"><div class="panel-title">结算单<small>共 ${state.settlements.length} 张</small></div>
        ${rows ? `<div class="table-wrap"><table><thead><tr><th>单号</th><th>核销点</th><th>结算周期</th><th>次数</th><th>单价</th><th>金额</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">还没有结算单</div>'}
      </section>`;
  }

  /** 结算单正本：打印出来给财务与合作方各留一份 */
  function billHTML(bill) {
    const lines = (bill.lines || []).map((line, index) => `<tr>
      <td>${index + 1}</td>
      <td>${esc(clock(line.at))}</td>
      <td>${esc(line.kindName)}</td>
      <td>${line.qty}</td>
      <td>${money(line.priceCents)}</td>
      <td>${money(line.amountCents)}</td>
      <td><span class="item-id">${esc(line.orderId)}</span></td>
    </tr>`).join('');
    const actions = bill.status === 'paid'
      ? '<span class="badge normal">已付款</span>'
      : `<div class="row-actions">
          ${bill.status === 'draft' ? `<button class="primary" data-bill-act="${esc(bill.id)}" data-act="confirm">确认结算单</button>` : ''}
          ${bill.status === 'confirmed' ? `<button class="primary" data-bill-act="${esc(bill.id)}" data-act="paid">标记已付款</button>` : ''}
          <button class="danger" data-bill-act="${esc(bill.id)}" data-act="void">作废</button>
        </div>`;
    return `<div class="no-print" style="margin-bottom:12px"><button data-bill-back="1">← 返回结算单列表</button> ${actions}
      <button class="primary" data-bill-ticket="${esc(bill.id)}">打小票凭条（58mm 云打印机）</button>
      <button data-bill-print="1">打印 A4 结算单</button>
      <span class="muted" style="font-size:12px">只含「${esc(bill.venueName)}」一家的核销记录，别家的次数在别家的单上；A4 件是盖章凭证，小票是现场核对凭条，两者单号一致</span></div>
      <section class="panel settle-sheet">
        <div class="settle-head">
          <div>
            <h1>特惠套餐权益核销结算单</h1>
            <p class="muted">结算口径：各项核销次数 × 该项单价（单价在套餐模板明细里配，与套餐售价无关）</p>
          </div>
          <div class="settle-no"><span>单号</span><strong>${esc(bill.no)}</strong></div>
        </div>
        <table class="settle-meta"><tbody>
          <tr><th>核销点</th><td>${esc(bill.venueName)}（${esc(bill.venueTypeName || bill.venueType)}）</td><th>结算周期</th><td>${esc(bill.start)} 至 ${esc(bill.end)}</td></tr>
          <tr><th>核销次数</th><td>${bill.count} 次</td><th>单价</th><td>${bill.priceCents === null || bill.priceCents === undefined ? '按项计价（见下方明细）' : money(bill.priceCents) + ' / 次'}</td></tr>
          <tr><th>应结金额</th><td colspan="3"><strong class="settle-total">${money(bill.amountCents)}</strong>（大写：${esc(bill.amountWords || '')}）</td></tr>
          <tr><th>状态</th><td>${esc(settleStatusName(bill.status))}</td><th>开单时间</th><td>${esc(clock(bill.createdAt))}</td></tr>
          <tr><th>制单人</th><td>${esc(bill.createdBy || '')}</td><th>结算依据</th><td>特惠套餐权益核销流水（按次结算，与套餐售价无关）</td></tr>
          ${bill.note ? `<tr><th>备注</th><td colspan="3">${esc(bill.note)}</td></tr>` : ''}
          ${bill.payNote ? `<tr><th>付款说明</th><td colspan="3">${esc(bill.payNote)}</td></tr>` : ''}
          ${bill.voidReason ? `<tr><th>作废原因</th><td colspan="3">${esc(bill.voidReason)}</td></tr>` : ''}
        </tbody></table>
        ${(bill.kinds || []).length > 1 ? `<div class="panel-title" style="margin-top:16px">按权益汇总</div>
        <div class="table-wrap"><table><thead><tr><th>权益</th><th>次数</th><th>小计</th></tr></thead><tbody>${bill.kinds.map(kind => `<tr><td>${esc(kind.kindName)}</td><td>${kind.count}</td><td>${money(kind.amountCents)}</td></tr>`).join('')}</tbody></table></div>` : ''}
        <div class="panel-title" style="margin-top:16px">核销明细<small>共 ${(bill.lines || []).length} 条</small></div>
        <div class="table-wrap"><table><thead><tr><th>#</th><th>核销时间</th><th>权益</th><th>次数</th><th>单价</th><th>金额</th><th>订单</th></tr></thead><tbody>${lines}</tbody></table></div>
        <div class="settle-note">本单一式两份，双方各执一份；经双方签字盖章后作为结算凭据。小票凭条（单号相同）仅为现场核销核对用，不作为正式凭证。</div>
        <div class="settle-sign">
          <div><span>平台方（盖章）</span><i></i><em>日期：____年__月__日</em></div>
          <div><span>合作方（盖章）</span><i></i><em>日期：____年__月__日</em></div>
        </div>
      </section>`;
  }

  function accountHTML() {
    const venueOptions = state.venues.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('');
    const rows = state.accounts.map(row => `<tr>
      <td><span class="item-name">${esc(row.username)}</span></td>
      <td>${esc(row.venueName)}</td>
      <td><span class="badge ${row.status === 'normal' ? 'normal' : 'hidden'}">${row.status === 'normal' ? '启用' : '停用'}</span></td>
      <td><div class="row-actions">
        <button data-pkg-reset="${esc(row.username)}">重置密码</button>
        <button class="${row.status === 'normal' ? 'danger' : ''}" data-pkg-status="${esc(row.username)}" data-next="${row.status === 'normal' ? 'disabled' : 'normal'}">${row.status === 'normal' ? '停用' : '启用'}</button>
      </div></td>
    </tr>`).join('');
    const issued = state.issued
      ? `<div class="info-bar"><strong>账号已开通</strong> ${esc(state.issued.username)} · ${esc(state.issued.venueName)}，初始密码 <strong>${esc(state.issued.initialPassword)}</strong>（只显示这一次，请线下转交并让对方尽快修改）</div>`
      : '';
    return `<section class="panel form-card"><div class="panel-title">开通合作方核销账号</div>
      ${issued}
      <p class="muted" style="font-size:12px">每个账号只绑定一个核销点，登录后只能核自己场所的权益，看不到订单金额与会员联系方式。</p>
      <form id="pkg-account-form"><div class="form-grid">
        <label class="field">核销点<select name="venueId" required>${venueOptions || '<option value="">（还没有核销点）</option>'}</select></label>
        <label class="field">登录账号<input name="username" required pattern="[a-zA-Z0-9_-]{3,40}" placeholder="如 hotel-front"></label>
        <label class="field">初始密码<input name="password" minlength="8" placeholder="至少 8 位，留空则自动生成"></label>
      </div><div class="form-actions"><button class="button primary" type="submit" ${venueOptions ? '' : 'disabled'}>开通账号</button></div></form>
    </section>
    <section class="panel"><div class="panel-title">核销账号<small>共 ${state.accounts.length} 个</small></div>
      ${rows ? `<div class="table-wrap"><table><thead><tr><th>账号</th><th>核销点</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">还没有开通任何核销账号</div>'}
    </section>`;
  }

  async function loadSettlements() {
    const data = await call('packages/settlements');
    state.settlements = data.rows || [];
    state.summary = data.summary || {};
  }

  async function render() {
    if (state.tab === 'settlements' && state.bill) {
      // 详情页不重新拉列表，避免打印时还在闪
      return billHTML(state.bill);
    }
    const [report, accounts, venues] = await Promise.all([call('packages/workspace'), call('packages/accounts'), call('packages/venues')]);
    state.accounts = accounts || [];
    state.venues = venues || [];
    if (state.tab === 'settlements') await loadSettlements();
    const tab = (id, label) => `<button data-pkg-tab="${id}" class="${state.tab === id ? 'active' : ''}">${label}</button>`;
    return `<div class="page-heading"><div><h1>核销对账与账号</h1><p>合作方按核销次数结算；账号只绑定一个核销点。</p></div></div>
      <div class="tabs">${tab('report', '核销对账')}${tab('settlements', '结算单')}${tab('accounts', '核销账号')}</div>
      ${state.tab === 'report' ? reportHTML(report) : state.tab === 'settlements' ? settlementHTML() : accountHTML()}`;
  }

  document.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      if (button.dataset.pkgTab) { state.tab = button.dataset.pkgTab; state.issued = null; state.bill = null; $('#view').innerHTML = await render(); return; }
      if (button.dataset.settleAll) {
        const form = document.querySelector('#pkg-settle-form');
        if (!form) return;
        const data = Object.fromEntries(new FormData(form));
        delete data.venueId;
        if (!confirm('给所有核销点各出一张结算单？本期已出过单的点、以及本期没有核销记录的点会自动跳过。')) return;
        button.disabled = true;
        const result = await call('packages/settlements/batch', 'POST', data);
        state.batch = result;
        state.tab = 'settlements';
        $('#view').innerHTML = await render();
        toast((result.created || []).length ? '已生成 ' + result.created.length + ' 张草稿，请逐张核对' : '本期没有需要新出单的核销点');
        return;
      }
      if (button.dataset.batchDismiss) { state.batch = null; $('#view').innerHTML = await render(); return; }
      if (button.dataset.billOpen) { state.bill = await call('packages/settlements/' + encodeURIComponent(button.dataset.billOpen)); state.tab = 'settlements'; $('#view').innerHTML = billHTML(state.bill); return; }
      if (button.dataset.billBack) { state.bill = null; $('#view').innerHTML = await render(); return; }
      if (button.dataset.billPrint) { window.print(); return; }
      if (button.dataset.billTicket) {
        const scope = state.bill?.venueName ? '「' + state.bill.venueName + '」' : '';
        if (!confirm('打印' + scope + '58mm 结算凭条（出 1 张，走云打印机）？\n这张单只含' + (scope || '本核销点') + '的核销记录，别家的单请在列表里分别打印。\n正式财务凭证请用「打印 A4 结算单」盖章，凭条只作现场核对。')) return;
        button.disabled = true;
        try {
          const result = await call('packages/settlements/' + encodeURIComponent(button.dataset.billTicket) + '/print', 'POST', { copies: 1 });
          toast(result.ok ? '已下发打印，机器应在几秒内出纸' : ('打印未成功：' + (result.error || result.reason || '未知原因')));
        } finally { button.disabled = false; }
        return;
      }
      if (button.dataset.billAct) {
        const act = button.dataset.act;
        if (act === 'confirm' && !confirm('确认后将锁定本单金额，之后才能标记付款。继续？')) return;
        if (act === 'paid' && !confirm('标记为已付款？请确认款项已实际支付给合作方。')) return;
        let payload = {};
        if (act === 'void') {
          const reason = prompt('作废原因（会记入操作日志）：', '金额有误，重新出单');
          if (reason === null) return;
          payload = { reason };
        }
        if (act === 'paid') {
          const note = prompt('付款说明（可留空）：', '');
          if (note === null) return;
          payload = { note };
        }
        const result = await call('packages/settlements/' + encodeURIComponent(button.dataset.billAct) + '/' + act, 'POST', payload);
        toast(act === 'confirm' ? '已确认' : act === 'paid' ? '已标记付款' : '已作废');
        state.bill = result;
        $('#view').innerHTML = billHTML(result);
        return;
      }
      if (button.dataset.pkgReset) {
        if (!confirm('重置该账号的密码？旧密码立即失效，会生成新密码并只显示一次。')) return;
        const result = await call('packages/accounts/' + encodeURIComponent(button.dataset.pkgReset) + '/password', 'POST', {});
        state.issued = { username: result.username, venueName: '（重置密码）', initialPassword: result.initialPassword };
        state.tab = 'accounts';
        $('#view').innerHTML = await render();
        toast('密码已重置，请复制新密码线下转交');
        return;
      }
      if (button.dataset.pkgStatus) {
        const next = button.dataset.next;
        if (!confirm(next === 'disabled' ? '停用后该核销点账号无法登录，已核销记录不受影响。继续？' : '重新启用该账号？')) return;
        await call('packages/accounts/' + encodeURIComponent(button.dataset.pkgStatus) + '/status', 'POST', { status: next });
        toast(next === 'disabled' ? '已停用' : '已启用');
        $('#view').innerHTML = await render();
        return;
      }
    } catch (error) { toast(error.message); }
  });

  document.addEventListener('submit', async event => {
    const id = event.target.getAttribute('id');
    if (id !== 'pkg-account-form' && id !== 'pkg-settle-form') return;
    event.preventDefault();
    const button = event.target.querySelector('button[type="submit"]');
    const data = Object.fromEntries(new FormData(event.target));
    try {
      if (button) button.disabled = true;
      if (id === 'pkg-account-form') {
        if (!data.password) delete data.password;
        const result = await call('packages/accounts', 'POST', data);
        state.issued = result;
        state.tab = 'accounts';
        $('#view').innerHTML = await render();
        toast('账号已开通，请复制初始密码线下转交');
        return;
      }
      const bill = await call('packages/settlements', 'POST', data);
      state.tab = 'settlements';
      state.bill = bill;
      $('#view').innerHTML = billHTML(bill);
      toast('结算单已生成（草稿），核对无误后点确认');
    } catch (error) { toast(error.message); if (button) button.disabled = false; }
  });

  return { render };
}
