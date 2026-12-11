/**
 * 商家入驻（总后台）
 *
 * 页面职责：录入入驻申请 → 审核 → 签协议 → 登记保证金 → 建店开号 → 日常暂停/退出，
 * 外加资质到期提醒与多店分账台账。
 *
 * EDI 资质办妥之前，这里是**唯一**的入驻入口：小程序端不开放自助申请，
 * 全部由平台管理人员代为录入。等资质下来，前端直接调同一组接口即可。
 *
 * 交互沿用易货专区的做法：document 级监听 + data-* 标记，
 * 不用给每个按钮单独绑定，刷新视图后也不会丢事件。
 */
export function createMerchantsPage({ api, esc, toast, refresh }) {
  let list = null;
  let detail = null;
  let mode = 'list';        // list | detail | create
  let activeId = '';
  let tab = 'applications'; // applications | settlements | rule
  let statusFilter = '';
  let busy = false;
  let settlementRows = [];

  const money = value => '¥' + Number(value || 0).toFixed(2);
  const stamp = iso => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '—');
  const day = iso => (iso ? String(iso).slice(0, 10) : '—');
  const pct = bps => (Number(bps || 0) / 100).toFixed(1) + '%';
  const empty = (cols, text) => `<tr><td colspan="${cols}" class="muted">${esc(text)}</td></tr>`;

  const statusTone = status => ({
    active: 'normal', submitted: 'amber', approved: 'amber', agreement_signed: 'amber',
    deposit_paid: 'amber', draft: 'muted', rejected: 'error', suspended: 'muted', exited: 'muted'
  }[status] || 'muted');
  const badge = (status, label) => `<span class="badge ${statusTone(status)}">${esc(label || status)}</span>`;
  const qualTone = state => ({ expired: 'error', expiring: 'amber', valid: 'normal' }[state] || 'muted');
  const qualLabel = row => ({ expired: '已过期', expiring: '即将到期', valid: '有效', none: '长期', unknown: '日期异常' }[row.state] || row.state);

  /* ------------------------------ 列表 ------------------------------ */

  function alertsCard(alerts) {
    if (!alerts || !alerts.length) return '';
    const rows = alerts.slice(0, 8).map(row => `<li>${esc(row.merchantName || '')} · ${esc(row.name)}${row.expiresAt ? '（' + esc(day(row.expiresAt)) + '）' : ''} <span class="badge ${qualTone(row.state)}">${row.daysLeft < 0 ? '已过期 ' + Math.abs(row.daysLeft) + ' 天' : '剩 ' + row.daysLeft + ' 天'}</span></li>`).join('');
    return `<section class="panel red-line"><div class="panel-header">资质到期提醒<small>${alerts.length} 项需要处理</small></div>
      <ul class="notice-list">${rows}</ul></section>`;
  }

  function countsRow(counts, rule) {
    const cells = [
      ['active', '经营中'], ['submitted', '待审核'], ['approved', '待签协议'],
      ['agreement_signed', '待缴保证金'], ['deposit_paid', '待开通'], ['suspended', '已暂停']
    ].map(([key, label]) => `<button class="stat-chip ${statusFilter === key ? 'on' : ''}" data-merchant-filter="${key}"><strong>${Number(counts[key] || 0)}</strong><small>${label}</small></button>`).join('');
    const deposit = rule.depositRequired
      ? `保证金 ${money(rule.depositCents / 100)}`
      : '保证金不强制';
    return `<div class="stat-chips">${cells}
      <span class="stat-chip static"><strong>${pct(rule.merchantBps)}</strong><small>商家分成</small></span>
      <span class="stat-chip static"><strong>T+${rule.settleCycleDays}</strong><small>结算周期</small></span>
      <span class="stat-chip static"><strong>${esc(deposit)}</strong><small>当前规则</small></span>
    </div>`;
  }

  function listTable(rows) {
    const body = rows.map(row => {
      const risk = row.qualificationRisk ? `<span class="badge amber">资质风险</span>` : '';
      const deposit = Number(row.depositRequiredCents) > 0
        ? `${money(row.depositPaidCents / 100)} / ${money(row.depositRequiredCents / 100)}`
        : '<span class="muted">不强制</span>';
      return `<tr data-merchant-open="${esc(row.id)}" style="cursor:pointer">
        <td><span class="row-name">${esc(row.merchantName)}</span><small>${esc(row.ownerMemberName || '')} · ${esc(row.contact || '')}</small></td>
        <td><code>${esc(row.licenseNo)}</code></td>
        <td>${badge(row.status, row.statusLabel)} ${risk}</td>
        <td class="money">${deposit}</td>
        <td>${row.shopName ? esc(row.shopName) : '<span class="muted">未建店</span>'}</td>
        <td>${esc(stamp(row.createdAt))}</td>
        <td><button class="button" data-merchant-open="${esc(row.id)}">查看</button></td>
      </tr>`;
    }).join('');
    return `<section class="panel">
      <div class="panel-header">入驻申请 <small>${rows.length} 家</small></div>
      <div class="table-wrap"><table>
        <thead><tr><th>商家 / 负责人</th><th>执照号</th><th>状态</th><th>保证金</th><th>店铺</th><th>录入时间</th><th>操作</th></tr></thead>
        <tbody>${body || empty(7, '还没有入驻申请。点右上角「录入商家」开始。')}</tbody>
      </table></div>
    </section>`;
  }

  function settlementTable() {
    const body = settlementRows.map(row => `<tr>
      <td><span class="row-name">${esc(row.merchantName || '')}</span><small>${esc(row.orderId)}</small></td>
      <td>${esc(row.areaLabel || '—')}</td>
      <td class="money">${money(row.totalCents / 100)}</td>
      <td class="money">${money(row.merchantCents / 100)}<small>${pct(row.bps)}</small></td>
      <td class="money">${money(row.platformCents / 100)}</td>
      <td>${esc(day(row.dueAt))}</td>
      <td><span class="badge ${{ pending: 'amber', settled: 'normal', reversed: 'muted' }[row.status] || 'muted'}">${esc(row.statusLabel)}</span></td>
      <td>${row.status === 'pending' ? `<button class="button" data-settle-mark="${esc(row.id)}">标记已结</button> <button class="button" data-settle-reverse="${esc(row.id)}">冲回</button>` : (row.status === 'settled' ? `<button class="button" data-settle-reverse="${esc(row.id)}">冲回</button>` : esc(row.note || ''))}</td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">多店分账台账<small>订单完成时按店铺分成比例生成，只记账不划款</small></div>
      <div class="table-wrap"><table>
        <thead><tr><th>商家 / 订单</th><th>板块</th><th>订单金额</th><th>商家应结</th><th>平台留存</th><th>应付日期</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${body || empty(8, '还没有分账记录。自营主店的订单不参与分账。')}</tbody>
      </table></div>
    </section>`;
  }

  function ruleCard(rule) {
    return `<section class="panel">
      <div class="panel-header">入驻与分账规则<small>改动只影响之后新批准或新成交的商家</small></div>
      <form id="merchant-rule-form" class="filters">
        <label>保证金<select name="depositRequired"><option value="0" ${rule.depositRequired ? '' : 'selected'}>不强制</option><option value="1" ${rule.depositRequired ? 'selected' : ''}>必缴</option></select></label>
        <label>保证金金额（元）<input name="depositYuan" value="${esc(String(Number(rule.depositCents) / 100))}" inputmode="decimal" style="width:110px"></label>
        <label>商家分成（%）<input name="merchantPercent" value="${esc(String(Number(rule.merchantBps) / 100))}" inputmode="decimal" style="width:90px"></label>
        <label>结算周期（天）<input name="settleCycleDays" value="${esc(String(rule.settleCycleDays))}" inputmode="numeric" style="width:80px"></label>
        <label>资质提醒（天）<input name="qualifyWarnDays" value="${esc(String(rule.qualifyWarnDays))}" inputmode="numeric" style="width:80px"></label>
        <label>协议版本<select name="agreementVersion"><option value="v1" ${rule.agreementVersion === 'v1' ? 'selected' : ''}>v1</option></select></label>
        <button class="button blue" ${busy ? 'disabled' : ''}>保存规则</button>
      </form>
      <div class="notice" style="margin:0 18px 16px">平台留存 = 100% − 商家分成（当前 ${pct(rule.platformBps)}）。分账只是台账，实际打款走线下对公，不经过平台商户号，避免形成二清。</div>
    </section>`;
  }

  /* ------------------------------ 录入 ------------------------------ */

  function createForm() {
    return `<div class="heading"><div><h1>录入商家入驻</h1><p>由平台代商家填写。保存后进入「录入中」，补完资质再提交审核。</p></div><button class="button" data-merchant-back>返回列表</button></div>
    <section class="panel">
      <div class="panel-header">主体资料</div>
      <form id="merchant-create-form" class="filters" style="align-items:flex-end">
        <label style="flex:1 1 220px">商家名称<input name="merchantName" required placeholder="与营业执照一致"></label>
        <label>主体类型<select name="merchantType"><option value="company">企业</option><option value="individual">个体工商户</option><option value="personal">自然人</option></select></label>
        <label style="flex:1 1 220px">营业执照号<input name="licenseNo" required placeholder="统一社会信用代码"></label>
        <label>法定代表人<input name="legalPerson" required style="width:110px"></label>
        <label>证件号码<input name="legalIdNo" style="width:170px"></label>
        <label>联系人<input name="contact" required style="width:110px"></label>
        <label>联系电话<input name="phone" required style="width:130px"></label>
        <label>邮箱<input name="email" style="width:170px"></label>
        <label style="flex:1 1 320px">经营地址<input name="address" required style="width:100%"></label>
        <label style="flex:1 1 320px">经营范围<input name="businessScope" placeholder="可留空"></label>
        <label>负责人会员 ID<input name="ownerMemberId" required placeholder="members 记录 ID" style="width:190px"></label>
        <label style="flex:1 1 260px">备注<input name="note" style="width:100%"></label>
        <label><span>保存后直接提交审核</span><select name="submit"><option value="0">否，先存草稿</option><option value="1">是</option></select></label>
        <div class="form-divider" style="flex:1 1 100%;margin:2px 0 -4px;padding-top:10px;border-top:1px dashed #d8dde3;font-weight:600;font-size:13px;color:#374151">结算账户<small style="font-weight:400;color:#6b7280;margin-left:8px">分账打款与保证金退还都走这个账户，开通前必须填齐</small></div>
        <label style="white-space:nowrap">账户类型<select name="accountType"><option value="corporate">对公账户</option><option value="personal">对私账户</option></select></label>
        <label style="flex:1 1 220px;min-width:210px;white-space:nowrap">账户户名<input name="accountName" placeholder="须与营业执照/法人一致" style="flex:1 1 auto;min-width:0"></label>
        <label style="flex:1 1 200px;min-width:190px;white-space:nowrap">开户银行<input name="bankName" placeholder="如 中国农业银行" style="flex:1 1 auto;min-width:0"></label>
        <label style="flex:1 1 190px;min-width:180px;white-space:nowrap">开户支行<input name="branchName" placeholder="如 三门县支行" style="flex:1 1 auto;min-width:0"></label>
        <label style="flex:1 1 240px;min-width:220px;white-space:nowrap">银行账号<input name="accountNo" inputmode="numeric" placeholder="8–32 位数字" style="flex:1 1 auto;min-width:0"></label>
        <button class="button blue" ${busy ? 'disabled' : ''}>保存</button>
      </form>
      <div class="notice" style="margin:0 18px 16px">负责人必须是已在册会员：店铺要挂在他名下，商家后台账号也按店铺隔离数据。会员记录 ID 可在「会员管理」里查。<br>结算账户可以先空着存草稿，但<b>开通前必须填齐</b>——它决定商家的分账打给谁、退保证金退回哪。</div>
    </section>`;
  }

  /* ------------------------------ 详情 ------------------------------ */

  function progressCard(row) {
    const steps = [
      ['submitted', '提交审核'], ['approved', '审核通过'], ['agreement_signed', '签署协议'],
      ['deposit_paid', '缴纳保证金'], ['active', '开通店铺']
    ];
    const order = ['draft', 'submitted', 'approved', 'agreement_signed', 'deposit_paid', 'active'];
    const current = order.indexOf(row.status);
    const done = row.status === 'rejected' ? 1 : current;
    const cells = steps.map(([key, label], index) => {
      const at = order.indexOf(key);
      const finished = done >= at;
      return `<div class="step ${finished ? 'done' : ''}"><span>${index + 1}</span><small>${label}</small></div>`;
    }).join('');
    const note = row.status === 'rejected' ? `<div class="notice error" style="margin-top:12px">已驳回：${esc(row.reviewNote || '')}</div>` : '';
    return `<section class="panel"><div class="panel-header">入驻进度 ${badge(row.status, row.statusLabel)}</div>
      <div class="steps-row">${cells}</div>${note}</section>`;
  }

  function profileCard(row) {
    const field = (label, value) => `<div class="detail-field"><label>${esc(label)}</label><div>${value || '<span class="muted">—</span>'}</div></div>`;
    return `<section class="panel">
      <div class="panel-header">主体资料</div>
      <div class="detail-grid">
        ${field('商家名称', esc(row.merchantName))}
        ${field('主体类型', esc(row.merchantTypeLabel))}
        ${field('营业执照号', `<code>${esc(row.licenseNo)}</code>`)}
        ${field('法定代表人', esc(row.legalPerson))}
        ${field('联系人 / 电话', esc((row.contact || '') + ' ' + (row.phone || '')))}
        ${field('经营地址', esc(row.address))}
        ${field('负责人会员', esc(row.ownerMemberName) + ' <small>' + esc(row.ownerMemberId) + '</small>')}
        ${field('店铺 / 账号', row.shopName ? esc(row.shopName) + ' <small>' + esc(row.accountUsername || '') + '</small>' : '<span class="muted">未建店</span>')}
        ${field('录入 / 开通', esc(stamp(row.createdAt)) + '<small>' + (row.activatedAt ? '开通 ' + esc(stamp(row.activatedAt)) : '未开通') + '</small>')}
        ${field('备注', esc(row.note || ''))}
      </div>
    </section>`;
  }

  function actionsCard(row) {
    const buttons = [];
    const actions = row.actions || [];
    if (actions.includes('submit')) buttons.push(`<button class="button blue" data-merchant-submit="${esc(row.id)}">提交审核</button>`);
    if (actions.includes('review')) buttons.push(`<button class="button blue" data-merchant-approve="${esc(row.id)}">审核通过</button> <button class="button" data-merchant-reject="${esc(row.id)}">驳回</button>`);
    if (actions.includes('sign')) buttons.push(`<button class="button blue" data-merchant-sign="${esc(row.id)}">登记协议签署</button>`);
    if (actions.includes('deposit')) buttons.push(`<button class="button blue" data-merchant-deposit="${esc(row.id)}">登记保证金到账</button>`);
    if (actions.includes('activate')) buttons.push(`<button class="button blue" data-merchant-activate="${esc(row.id)}">建店并开通账号</button>`);
    if (actions.includes('suspend')) buttons.push(`<button class="button" data-merchant-suspend="${esc(row.id)}">暂停营业</button>`);
    if (actions.includes('resume')) buttons.push(`<button class="button blue" data-merchant-resume="${esc(row.id)}">恢复营业</button>`);
    if (row.status === 'suspended' || row.status === 'active') buttons.push(`<button class="button" data-merchant-exit="${esc(row.id)}">办理退出</button>`);
    if (Number(row.depositBalanceCents) > 0) buttons.push(`<button class="button" data-merchant-deposit-adjust="${esc(row.id)}">扣抵 / 退还保证金</button>`);
    const alertHtml = (row.alerts || []).map(text => `<div class="notice amber">${esc(text)}</div>`).join('');
    return `<section class="panel">
      <div class="panel-header">可执行操作</div>
      ${alertHtml}
      <div class="filters" style="padding-bottom:16px">${buttons.join(' ') || '<span class="muted">当前状态没有可执行的操作。</span>'}</div>
    </section>`;
  }

  function agreementCard(row) {
    const a = row.agreement;
    if (!a) return `<section class="panel"><div class="panel-header">入驻协议</div><div class="notice" style="margin:0 18px 16px">尚未签署。审核通过后在这里登记签署（记录版本、签署人、时间与条款指纹）。</div></section>`;
    return `<section class="panel">
      <div class="panel-header">入驻协议</div>
      <div class="detail-grid">
        <div class="detail-field"><label>协议</label><div>${esc(a.title)} <small>${esc(a.version)}</small></div></div>
        <div class="detail-field"><label>签署人</label><div>${esc(a.signedBy)}</div></div>
        <div class="detail-field"><label>签署时间</label><div>${esc(stamp(a.signedAt))}</div></div>
        <div class="detail-field"><label>协议编号</label><div>${esc(a.fileNo || '—')}</div></div>
        <div class="detail-field"><label>条款指纹</label><div><code style="font-size:11px">${esc(String(a.digest || '').slice(0, 24))}…</code><small>签署时的条款快照哈希，改模板不影响已签记录</small></div></div>
      </div>
    </section>`;
  }

  function depositCard(row) {
    const logs = row.depositLogs || [];
    const body = logs.map(log => `<tr>
      <td>${esc(log.directionLabel)}</td>
      <td class="money">${money(log.amountCents / 100)}</td>
      <td>${esc(log.voucherNo || '—')}</td>
      <td>${esc(log.paidAt || day(log.createdAt))}</td>
      <td>${esc(log.note || '')}</td>
      <td>${esc(log.actor || '')}</td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">保证金台账<small>应缴 ${money(row.depositRequiredCents / 100)} · 可用 ${money(row.depositBalanceCents / 100)}</small></div>
      <div class="table-wrap"><table>
        <thead><tr><th>类型</th><th>金额</th><th>流水号</th><th>到账日</th><th>说明</th><th>经办人</th></tr></thead>
        <tbody>${body || empty(6, '还没有保证金流水。')}</tbody>
      </table></div>
      <div class="notice" style="margin:0 18px 16px">保证金为线下对公转账，这里只登记台账：不动会员账户、不进平台资金流水。</div>
    </section>`;
  }

  function qualificationCard(row) {
    const rows = (row.qualifications || []).map(q => `<tr>
      <td>${esc(q.name)}<small>${esc(q.issuer || '')}</small></td>
      <td><code>${esc(q.number)}</code></td>
      <td>${esc(day(q.expiresAt))}</td>
      <td><span class="badge ${qualTone(q.state)}">${qualLabel(q)}</span>${q.daysLeft !== null && q.daysLeft !== undefined ? `<small>${q.daysLeft < 0 ? '已过期 ' + Math.abs(q.daysLeft) + ' 天' : '剩 ' + q.daysLeft + ' 天'}</small>` : ''}</td>
      <td><button class="button" data-qual-edit="${esc(q.id)}" data-app="${esc(row.id)}">改有效期</button> <button class="button" data-qual-remove="${esc(q.id)}" data-app="${esc(row.id)}">删除</button></td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">经营资质<small>到期前 ${esc(String((row.qualificationWarnDays || 30)))} 天开始提醒</small></div>
      <div class="table-wrap"><table>
        <thead><tr><th>资质</th><th>证件编号</th><th>有效期至</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${rows || empty(5, '还没有录入资质。营业执照为必录项。')}</tbody>
      </table></div>
      <form id="merchant-qual-form" class="filters" data-app="${esc(row.id)}">
        <label>类型<select name="type"><option value="license">营业执照</option><option value="food">食品经营许可证</option><option value="health">卫生/健康证</option><option value="brand">品牌授权书</option><option value="import">进口报关/检验检疫</option><option value="other">其他资质</option></select></label>
        <label>名称<input name="name" placeholder="留空用类型名" style="width:150px"></label>
        <label>证件编号<input name="number" required style="width:180px"></label>
        <label>发证机关<input name="issuer" style="width:150px"></label>
        <label>有效期至<input name="expiresAt" type="date" style="width:150px"></label>
        <button class="button blue" ${busy ? 'disabled' : ''}>录入资质</button>
      </form>
    </section>`;
  }

  /**
   * 结算账户卡片。账号只显示脱敏值（前 4 后 4），编辑时留空表示不改——
   * 绝不把完整账号回填到 DOM，避免截图、录屏、前端日志外泄卡号。
   */
  function bankAccountCard(row) {
    const b = row.bankAccount || {};
    const stateBadge = !b.complete
      ? '<span class="badge error">未填齐</span>'
      : (b.verified ? '<span class="badge normal">已核验</span>' : '<span class="badge amber">待核验</span>');
    const typeOptions = ['corporate', 'personal'].map(value =>
      `<option value="${value}" ${b.accountType === value ? 'selected' : ''}>${value === 'corporate' ? '对公账户' : '对私账户'}</option>`).join('');
    return `<section class="panel">
      <div class="panel-header">结算账户（打款用）<small>${esc(b.complete ? '账号 ' + (b.accountNoMasked || '') : '尚未填齐：' + (b.missing || []).join('、'))}</small></div>
      <div class="detail-grid">
        <div class="detail-field"><label>账户类型</label><div>${esc(b.accountTypeLabel || '—')}</div></div>
        <div class="detail-field"><label>账户户名</label><div>${esc(b.accountName || '—')}${b.nameMismatch ? ' <span class="badge amber">与商家名称不一致</span>' : ''}</div></div>
        <div class="detail-field"><label>开户银行</label><div>${esc([b.bankName, b.branchName].filter(Boolean).join(' ') || '—')}</div></div>
        <div class="detail-field"><label>银行账号</label><div><code>${esc(b.accountNoMasked || '—')}</code> ${stateBadge}</div></div>
        <div class="detail-field"><label>核验时间</label><div>${b.verifiedAt ? esc(stamp(b.verifiedAt)) : '—'}</div></div>
        <div class="detail-field"><label>最后修改</label><div>${b.updatedAt ? esc(stamp(b.updatedAt)) + (b.updatedBy ? ' · ' + esc(b.updatedBy) : '') : '—'}</div></div>
      </div>
      <form id="merchant-bank-form" class="filters" data-app="${esc(row.id)}" style="align-items:flex-end">
        <label style="white-space:nowrap">账户类型<select name="accountType">${typeOptions}</select></label>
        <label style="flex:1 1 220px;min-width:210px;white-space:nowrap">账户户名<input name="accountName" value="${esc(b.accountName || '')}" placeholder="须与营业执照/法人一致" style="flex:1 1 auto;min-width:0"></label>
        <label style="flex:1 1 200px;min-width:190px;white-space:nowrap">开户银行<input name="bankName" value="${esc(b.bankName || '')}" style="flex:1 1 auto;min-width:0"></label>
        <label style="flex:1 1 180px;min-width:170px;white-space:nowrap">开户支行<input name="branchName" value="${esc(b.branchName || '')}" style="flex:1 1 auto;min-width:0"></label>
        <label style="flex:1 1 240px;min-width:220px;white-space:nowrap">银行账号<input name="accountNo" inputmode="numeric" autocomplete="off" placeholder="${b.hasAccountNo ? '已录入 ****' + esc(b.accountNoTail) + '，留空不改' : '8–32 位数字'}" style="flex:1 1 auto;min-width:0"></label>
        <label style="white-space:nowrap">核验<select name="verified"><option value="0" ${b.verified ? '' : 'selected'}>未核验</option><option value="1" ${b.verified ? 'selected' : ''}>已核验（小额打款确认过）</option></select></label>
        <button class="button blue" ${busy ? 'disabled' : ''}>保存结算账户</button>
      </form>
      <div class="notice${b.complete ? '' : ' amber'}" style="margin:0 18px 16px">${b.complete
        ? '换账号后核验状态会自动回到「未核验」，建议先做一笔小额打款确认户名与账号一致，再给商家结算。'
        : (row.status === 'active'
          ? '该商家已开业但账户未填齐：分账打不出去、保证金也退不回来，请尽快向商家索取开户许可证或银行账户截图后补录。'
          : '账户未填齐前不能开通店铺：分账结不出去、保证金也退不回来。请让商家提供开户许可证或银行账户信息截图。')}</div>
    </section>`;
  }

  function shopConfigCard(row) {
    if (!row.shopId) return '';
    const d = row.decoration || {};
    const p = row.payment || {};
    const templateLabels = { default: '默认模板', seafood: '海鲜生鲜', minimal: '极简白', market: '市集杂货' };
    const decoStates = { pending: '待装修', configured: '已配置', online: '已上线' };
    const payMode = p.mode === 'own' ? '自有商户号' : '平台代收';
    const payState = p.verified ? '<span class="badge normal">校验通过</span>' : (p.mode === 'own' ? '<span class="badge amber">待校验</span>' : '<span class="badge muted">未绑定</span>');
    return `<section class="panel">
      <div class="panel-header">店铺装修与收款<small>店铺 ${esc(row.shopId)}</small></div>
      <div class="detail-grid">
        <div class="detail-field"><label>装修模板</label><div>${esc(templateLabels[d.template] || d.template || '—')}</div></div>
        <div class="detail-field"><label>主色</label><div><span style="display:inline-block;width:14px;height:14px;border-radius:3px;border:1px solid #ccc;background:${esc(d.themeColor || '#ccc')};vertical-align:-2px"></span> ${esc(d.themeColor || '—')}</div></div>
        <div class="detail-field"><label>装修状态</label><div>${esc(decoStates[d.status] || d.status || '待装修')}${d.updatedAt ? '<small>' + esc(stamp(d.updatedAt)) + '</small>' : ''}</div></div>
        <div class="detail-field"><label>原在线收款模式</label><div>${esc(payMode)} ${payState}</div></div>
        <div class="detail-field"><label>商户号</label><div>${esc(p.merchantNo || '—')}</div></div>
        <div class="detail-field"><label>子商户号</label><div>${esc(p.subMchId || '—')}</div></div>
      </div>
      ${row.huifu?.mno ? '' : `<div class="notice amber" style="margin:0 18px 16px">未独立进件：本店订单会先用<b>平台商户号</b>收款，再由平台结算给商家，属于二清。请先在汇付完成该商家的子商户进件，把商户号填到下面「汇付独立收款」后再上架商品。</div>`}
      <form id="merchant-decoration-form" class="filters" data-app="${esc(row.id)}">
        <label>装修模板<select name="template"><option value="default" ${d.template === 'default' ? 'selected' : ''}>默认模板</option><option value="seafood" ${d.template === 'seafood' ? 'selected' : ''}>海鲜生鲜</option><option value="minimal" ${d.template === 'minimal' ? 'selected' : ''}>极简白</option><option value="market" ${d.template === 'market' ? 'selected' : ''}>市集杂货</option></select></label>
        <label>主色<input name="themeColor" type="color" value="${esc(d.themeColor || '#c0392b')}" style="padding:2px;width:60px;height:32px"></label>
        <label>首页横幅<input name="banner" value="${esc(d.banner || '')}" placeholder="/assets/xxx.png" style="width:220px"></label>
        <label>状态<select name="status"><option value="pending" ${d.status === 'pending' ? 'selected' : ''}>待装修</option><option value="configured" ${d.status === 'configured' ? 'selected' : ''}>已配置</option><option value="online" ${d.status === 'online' ? 'selected' : ''}>已上线</option></select></label>
        <button class="button" ${busy ? 'disabled' : ''}>保存装修</button>
      </form>
      ${row.suixingpay ? `<form id="merchant-sxf-form" class="filters" data-app="${esc(row.id)}">
        <label>收款方式<select name="mode"><option value="default">跟随平台</option><option value="suixingpay" ${row.suixingpay.mode === 'suixingpay' ? 'selected' : ''}>随行付独立收款</option><option value="huifu" ${row.huifu?.mno ? 'selected' : ''}>汇付独立收款</option></select></label>
        <label data-sxf-independent ${row.suixingpay.mode === 'suixingpay' ? '' : 'hidden style="display:none"'}>随行付商户编号<input name="mno" inputmode="numeric" maxlength="15" value="${esc(row.suixingpay.mno)}"></label>
        <input name="platformPercent" type="hidden" value="${esc(row.suixingpay.platformPercent)}">
        <label data-huifu-independent ${row.huifu?.mno ? '' : 'hidden style="display:none"'}>汇付商户号<input name="huifuMno" maxlength="32" value="${esc(row.huifu?.mno || '')}"></label>
        <input name="huifuPercent" type="hidden" value="${esc(row.huifu?.platformPercent ?? 0)}">
        <button class="button" ${busy ? 'disabled' : ''}>保存收款设置</button>
      </form>` : ''}
      <details><summary>原在线收款资料登记</summary><form id="merchant-payment-form" class="filters" data-app="${esc(row.id)}">
        <label>收款模式<select name="mode"><option value="platform" ${p.mode !== 'own' ? 'selected' : ''}>平台代收</option><option value="own" ${p.mode === 'own' ? 'selected' : ''}>自有商户号（仅登记）</option></select></label>
        <label>商户号<input name="merchantNo" value="${esc(p.merchantNo || '')}" style="width:180px"></label>
        <label>子商户号<input name="subMchId" value="${esc(p.subMchId || '')}" style="width:180px"></label>
        <label>校验<select name="verified"><option value="0" ${p.verified ? '' : 'selected'}>未校验</option><option value="1" ${p.verified ? 'selected' : ''}>已校验</option></select></label>
        <button class="button" ${busy ? 'disabled' : ''}>保存收款配置</button>
      </form>
      <div class="notice amber" style="margin:0 18px 16px">此处只登记原微信资料，不影响随行付收款。</div></details>
    </section>`;
  }

  function settlementSummaryCard(row) {
    const t = row.settlementTotals || { pendingCents: 0, settledCents: 0, platformCents: 0, count: 0 };
    return `<section class="panel">
      <div class="panel-header">分账汇总<small>商家 ${pct(row.settlement?.merchantBps)} · T+${esc(String(row.settlement?.cycleDays ?? 0))}</small></div>
      <div class="detail-grid">
        <div class="detail-field"><label>待结算</label><div class="money">${money(t.pendingCents / 100)}</div></div>
        <div class="detail-field"><label>已结算</label><div class="money">${money(t.settledCents / 100)}</div></div>
        <div class="detail-field"><label>平台留存</label><div class="money">${money(t.platformCents / 100)}</div></div>
        <div class="detail-field"><label>记录数</label><div>${Number(t.count || 0)}</div></div>
      </div>
    </section>`;
  }

  function detailView() {
    const row = detail;
    return `<div class="heading"><div><h1>${esc(row.merchantName)}</h1><p>${badge(row.status, row.statusLabel)} ${row.shopName ? '· 店铺 ' + esc(row.shopName) : ''} ${row.accountUsername ? '· 账号 ' + esc(row.accountUsername) : ''}</p></div>
      <button class="button" data-merchant-back>返回列表</button></div>
      ${progressCard(row)}
      ${actionsCard(row)}
      ${profileCard(row)}
      ${qualificationCard(row)}
      ${agreementCard(row)}
      ${depositCard(row)}
      ${bankAccountCard(row)}
      ${shopConfigCard(row)}
      ${settlementSummaryCard(row)}`;
  }

  /* ------------------------------ 渲染 ------------------------------ */

  async function render() {
    if (mode === 'create') return createForm();
    if (mode === 'detail' && activeId) {
      detail = await api('merchants/' + encodeURIComponent(activeId));
      return detailView();
    }
    list = await api('merchants' + (statusFilter ? '?status=' + encodeURIComponent(statusFilter) : ''));
    const tabs = `<div class="tabs">
      <button class="${tab === 'applications' ? 'active' : ''}" data-merchant-tab="applications">入驻申请</button>
      <button class="${tab === 'settlements' ? 'active' : ''}" data-merchant-tab="settlements">分账台账</button>
      <button class="${tab === 'rule' ? 'active' : ''}" data-merchant-tab="rule">规则设置</button>
    </div>`;
    let body = '';
    if (tab === 'rule') body = ruleCard(list.rule);
    else if (tab === 'settlements') { body = settlementTable(); }
    else body = `${countsRow(list.counts, list.rule)}${listTable(list.rows)}`;
    return `<div class="heading"><div><h1>商家入驻</h1><p>EDI 资质办妥前由平台代录入；商家自助入口暂不开放。</p></div>
      <div><button class="button" data-merchant-refresh>刷新</button> <button class="button blue" data-merchant-new>＋ 录入商家</button></div></div>
      ${tabs}
      ${alertsCard(list.alerts)}
      ${body}`;
  }

  /* ------------------------------ 交互 ------------------------------ */

  document.addEventListener('change', event => {
    const field = event.target;
    if (field.form?.id !== 'merchant-sxf-form' || field.name !== 'mode') return;
    for (const label of field.form.querySelectorAll('[data-sxf-independent]')) {
      label.hidden = field.value !== 'suixingpay';
      label.style.display = label.hidden ? 'none' : '';
    }
    for (const label of field.form.querySelectorAll('[data-huifu-independent]')) {
      label.hidden = field.value !== 'huifu';
      label.style.display = label.hidden ? 'none' : '';
    }
  });

  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form || !form.id) return;
    if (!['merchant-create-form', 'merchant-rule-form', 'merchant-qual-form', 'merchant-decoration-form', 'merchant-payment-form', 'merchant-sxf-form', 'merchant-bank-form'].includes(form.id)) return;
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      if (form.id === 'merchant-create-form') {
        const created = await api('merchants', 'POST', {
          merchantName: data.merchantName, merchantType: data.merchantType, licenseNo: data.licenseNo,
          legalPerson: data.legalPerson, legalIdNo: data.legalIdNo, businessScope: data.businessScope,
          contact: data.contact, phone: data.phone, email: data.email, address: data.address,
          ownerMemberId: data.ownerMemberId, note: data.note, submit: data.submit === '1',
          bankAccount: {
            accountType: data.accountType, accountName: data.accountName, bankName: data.bankName,
            branchName: data.branchName, accountNo: data.accountNo
          }
        });
        toast('入驻申请已保存');
        mode = 'detail'; activeId = created.id;
      } else if (form.id === 'merchant-rule-form') {
        await api('merchants/rule', 'PUT', {
          depositRequired: data.depositRequired === '1',
          depositYuan: data.depositYuan,
          merchantPercent: data.merchantPercent,
          settleCycleDays: data.settleCycleDays,
          qualifyWarnDays: data.qualifyWarnDays,
          agreementVersion: data.agreementVersion
        });
        toast('规则已保存');
      } else if (form.id === 'merchant-qual-form') {
        const appId = form.dataset.app;
        await api('merchants/' + encodeURIComponent(appId) + '/qualifications', 'POST', {
          type: data.type, name: data.name, number: data.number, issuer: data.issuer, expiresAt: data.expiresAt
        });
        toast('资质已录入');
      } else if (form.id === 'merchant-decoration-form') {
        const appId = form.dataset.app;
        await api('merchants/' + encodeURIComponent(appId) + '/shop-config', 'POST', {
          decoration: { template: data.template, themeColor: data.themeColor, banner: data.banner, status: data.status }
        });
        toast('店铺装修已保存');
      } else if (form.id === 'merchant-bank-form') {
        const appId = form.dataset.app;
        await api('merchants/' + encodeURIComponent(appId) + '/bank-account', 'POST', {
          accountType: data.accountType, accountName: data.accountName, bankName: data.bankName,
          branchName: data.branchName, accountNo: data.accountNo, verified: data.verified === '1'
        });
        toast('结算账户已保存');
      } else if (form.id === 'merchant-sxf-form') {
        await api('merchants/' + encodeURIComponent(form.dataset.app) + '/suixingpay', 'POST', {
          mode: data.mode, mno: data.mode === 'huifu' ? data.huifuMno : data.mno, platformPercent: data.mode === 'huifu' ? data.huifuPercent : data.platformPercent
        });
        toast(data.mode === 'default' ? '已改为跟随平台' : '独立收款已保存');
      } else if (form.id === 'merchant-payment-form') {
        const appId = form.dataset.app;
        await api('merchants/' + encodeURIComponent(appId) + '/shop-config', 'POST', {
          payment: { mode: data.mode, merchantNo: data.merchantNo, subMchId: data.subMchId, verified: data.verified === '1' }
        });
        toast('收款配置已保存');
      }
      await refresh();
    } catch (error) {
      toast(error.message);
    } finally {
      busy = false;
    }
  });

  document.addEventListener('click', async event => {
    const target = event.target;

    if (target.closest('[data-merchant-new]')) { mode = 'create'; detail = null; await refresh(); return; }
    if (target.closest('[data-merchant-back]')) { mode = 'list'; activeId = ''; detail = null; await refresh(); return; }
    if (target.closest('[data-merchant-refresh]')) { await refresh(); return; }

    const tabHit = target.closest('[data-merchant-tab]');
    if (tabHit) {
      tab = tabHit.dataset.merchantTab;
      if (tab === 'settlements') settlementRows = await api('merchants/settlements');
      await refresh();
      return;
    }

    const filterHit = target.closest('[data-merchant-filter]');
    if (filterHit) {
      const next = filterHit.dataset.merchantFilter;
      statusFilter = statusFilter === next ? '' : next;
      await refresh();
      return;
    }

    const openHit = target.closest('[data-merchant-open]');
    if (openHit) { activeId = openHit.dataset.merchantOpen; mode = 'detail'; await refresh(); return; }

    if (busy) return;
    const submitBtn = target.closest('[data-merchant-submit]');
    const approveBtn = target.closest('[data-merchant-approve]');
    const rejectBtn = target.closest('[data-merchant-reject]');
    const signBtn = target.closest('[data-merchant-sign]');
    const depositBtn = target.closest('[data-merchant-deposit]');
    const activateBtn = target.closest('[data-merchant-activate]');
    const suspendBtn = target.closest('[data-merchant-suspend]');
    const resumeBtn = target.closest('[data-merchant-resume]');
    const exitBtn = target.closest('[data-merchant-exit]');
    const adjustBtn = target.closest('[data-merchant-deposit-adjust]');
    const qualEdit = target.closest('[data-qual-edit]');
    const qualRemove = target.closest('[data-qual-remove]');
    const settleMark = target.closest('[data-settle-mark]');
    const settleReverse = target.closest('[data-settle-reverse]');

    const hit = submitBtn || approveBtn || rejectBtn || signBtn || depositBtn || activateBtn || suspendBtn || resumeBtn || exitBtn || adjustBtn || qualEdit || qualRemove || settleMark || settleReverse;
    if (!hit) return;

    const id = (submitBtn || approveBtn || rejectBtn || signBtn || depositBtn || activateBtn || suspendBtn || resumeBtn || exitBtn || adjustBtn || qualEdit || qualRemove || settleMark || settleReverse).dataset[
      submitBtn ? 'merchantSubmit' : approveBtn ? 'merchantApprove' : rejectBtn ? 'merchantReject' : signBtn ? 'merchantSign' : depositBtn ? 'merchantDeposit' : activateBtn ? 'merchantActivate' : suspendBtn ? 'merchantSuspend' : resumeBtn ? 'merchantResume' : exitBtn ? 'merchantExit' : adjustBtn ? 'merchantDepositAdjust' : qualEdit ? 'qualEdit' : qualRemove ? 'qualRemove' : settleMark ? 'settleMark' : 'settleReverse'
    ];

    busy = true;
    try {
      if (submitBtn) {
        await api('merchants/' + id + '/submit', 'POST', {});
        toast('已提交审核');
      } else if (approveBtn) {
        const note = window.prompt('审核意见（可留空）', '资料齐全，同意入驻') || '';
        await api('merchants/' + id + '/review', 'POST', { decision: 'approve', note });
        toast('审核通过，等待签协议');
      } else if (rejectBtn) {
        const note = window.prompt('请填写驳回原因（至少 2 个字）', '');
        if (!note || String(note).trim().length < 2) { toast('驳回原因至少 2 个字'); return; }
        await api('merchants/' + id + '/review', 'POST', { decision: 'reject', note: String(note).trim() });
        toast('已驳回');
      } else if (signBtn) {
        const signedBy = window.prompt('签署人姓名（与协议落款一致）', detail?.legalPerson || '');
        if (!signedBy || String(signedBy).trim().length < 1) { toast('请填写签署人'); return; }
        const fileNo = window.prompt('纸质协议编号（可留空）', 'HT-') || '';
        await api('merchants/' + id + '/agreement', 'POST', { signedBy: String(signedBy).trim(), fileNo: String(fileNo).trim() });
        toast('协议签署已登记');
      } else if (depositBtn) {
        const required = Number(detail?.depositRequiredCents || 0) / 100;
        const amount = window.prompt('本次到账金额（元）', required ? String(required) : '');
        if (amount === null) return;
        const voucherNo = window.prompt('银行流水号', 'BANK-');
        if (!voucherNo || String(voucherNo).trim().length < 4) { toast('流水号至少 4 位'); return; }
        const bankName = window.prompt('付款账户 / 开户行（可留空）', '') || '';
        await api('merchants/' + id + '/deposit', 'POST', { amountYuan: String(amount).trim(), voucherNo: String(voucherNo).trim(), bankName: String(bankName).trim() });
        toast('保证金已登记');
      } else if (activateBtn) {
        const shopname = window.prompt('店铺名称（小程序里显示的名字）', detail?.merchantName || '');
        if (!shopname || String(shopname).trim().length < 2) { toast('店铺名称至少 2 个字'); return; }
        const username = window.prompt('商家后台账号（小写字母开头）', '');
        if (!username || String(username).trim().length < 3) { toast('账号至少 3 位'); return; }
        const password = window.prompt('初始密码（至少 8 位，请自行转告商家）', '');
        if (!password || String(password).length < 8) { toast('密码至少 8 位'); return; }
        await api('merchants/' + id + '/activate', 'POST', { shopname: String(shopname).trim(), username: String(username).trim(), password: String(password) });
        toast('店铺与账号已开通');
      } else if (suspendBtn) {
        const note = window.prompt('暂停原因（会记入操作日志）', '');
        if (!note || String(note).trim().length < 2) { toast('请填写暂停原因'); return; }
        await api('merchants/' + id + '/status', 'POST', { action: 'suspend', note: String(note).trim() });
        toast('已暂停营业');
      } else if (resumeBtn) {
        await api('merchants/' + id + '/status', 'POST', { action: 'resume', note: '平台恢复营业' });
        toast('已恢复营业');
      } else if (exitBtn) {
        if (!window.confirm('退出前须先退清保证金。确认办理退出？')) return;
        const note = window.prompt('退出原因', '合作终止');
        if (!note || String(note).trim().length < 2) { toast('请填写退出原因'); return; }
        await api('merchants/' + id + '/status', 'POST', { action: 'exit', note: String(note).trim() });
        toast('已办理退出');
      } else if (adjustBtn) {
        const direction = window.prompt('输入 deduct 扣抵 / refund 退还', 'deduct');
        if (!['deduct', 'refund'].includes(String(direction || '').trim())) { toast('只能填 deduct 或 refund'); return; }
        const amount = window.prompt('金额（元）', '');
        if (amount === null || !String(amount).trim()) return;
        const note = window.prompt('原因（至少 2 个字）', '');
        if (!note || String(note).trim().length < 2) { toast('请填写原因'); return; }
        await api('merchants/' + id + '/deposit-adjust', 'POST', { direction: String(direction).trim(), amountYuan: String(amount).trim(), note: String(note).trim() });
        toast('保证金台账已更新');
      } else if (qualEdit) {
        const current = (detail?.qualifications || []).find(q => q.id === id);
        const expiresAt = window.prompt('新的有效期（YYYY-MM-DD，留空表示长期）', current?.expiresAt || '');
        if (expiresAt === null) return;
        await api('merchants/' + qualEdit.dataset.app + '/qualifications/' + id, 'PUT', { expiresAt: String(expiresAt).trim() });
        toast('有效期已更新，提醒随之重算');
      } else if (qualRemove) {
        if (!window.confirm('确认删除这条资质？删除后不再参与到期提醒。')) return;
        await api('merchants/' + qualRemove.dataset.app + '/qualifications/' + id, 'DELETE', {});
        toast('资质已删除');
      } else if (settleMark) {
        await api('merchants/settlements/' + id + '/action', 'POST', { action: 'settle' });
        settlementRows = await api('merchants/settlements');
        toast('已标记结算');
      } else if (settleReverse) {
        if (!window.confirm('冲回后这条分账不再计入应结，确认？')) return;
        await api('merchants/settlements/' + id + '/action', 'POST', { action: 'reverse' });
        settlementRows = await api('merchants/settlements');
        toast('已冲回');
      }
      await refresh();
    } catch (error) {
      toast(error.message);
    } finally {
      busy = false;
    }
  });

  return { render };
}
