/**
 * 权益发行面板（挂在「渔洲易选总账号」页）
 *
 * 两块内容：
 *   1. 邀请赠券规则：每人 200 券（可调），**第一级由总账号出、第二级及以下由邀请人出**；
 *   2. 批量发放抵扣券：按名单从总账号发（首批会员每人 2 万），
 *      预检 → 二次确认 → 整批一个事务入账，重复点发放不会二次发钱。
 *
 * 这里只负责展示与交互，金额校验、幂等与记账全部在 backend/root-grants.mjs 与 invite-gift.mjs 里，
 * 前端藏按钮不算权限控制（只读账号的写请求由服务端 403）。
 */
export function createIssuancePanel({ api, esc, toast, refresh }) {
  let gift = null, grants = null, lastResult = null, busy = false;
  // 预检后页面会整块重绘，表单内容必须自己留住，否则「预检完再点发放」就变成空名单
  const draft = { members: '', amountYuan: '20000', label: '首批', note: '' };
  // 发放批次的折叠与区间状态。render() 每次整块覆盖 DOM，展开态留不住，只能记在这里；
  // 与流水、现金台账各自独立，互不覆盖。
  const batchFilter = { open: true, from: '', to: '', days: 3 };

  const yuan = value => '¥ ' + Number(value || 0).toFixed(2);
  const stamp = iso => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16) : '—');
  const statusLabel = {
    ok: '可发放', duplicate: '本批已发', 'not-found': '未找到', ambiguous: '重名', 'is-root': '总账号', disabled: '已停用'
  };
  const statusBadge = status => `<span class="badge ${status === 'ok' ? 'normal' : status === 'duplicate' ? 'running' : 'hidden'}">${esc(statusLabel[status] || status)}</span>`;

  function giftCard() {
    const rule = gift?.rule || { giftYuan: '200', maxYuan: '2000', version: 0 };
    const stats = gift?.stats || {};
    const rootFunded = stats.rootFunded || { count: 0, yuan: '0.00' };
    const inviterFunded = stats.inviterFunded || { count: 0, yuan: '0.00' };
    return `<section class="panel blue-line">
      <div class="panel-header">邀请赠券<small>每位新会员固定一笔，出资方按层级分</small></div>
      <div class="detail-grid" style="padding:0 18px 6px">
        <div class="detail-field"><label>第一级（总账号邀请）</label><div>总账号出资 <small>邀请人余额一分不动</small></div></div>
        <div class="detail-field"><label>第二级及以下</label><div>邀请人本人抵扣券出资 <small>可用券不足 200 则本次不发，关系与注册照常</small></div></div>
        <div class="detail-field"><label>每人赠券</label><div><strong>${yuan(rule.giftYuan)}</strong>（单人上限 ${yuan(rule.maxYuan)}）</div></div>
        <div class="detail-field"><label>已发</label><div>${Number(stats.issuedCount) || 0} 人 · 合计 ${yuan(stats.issuedYuan)}</div></div>
        <div class="detail-field"><label>其中总账号出资</label><div>${Number(rootFunded.count) || 0} 人 · ${yuan(rootFunded.yuan)}</div></div>
        <div class="detail-field"><label>其中邀请人出资</label><div>${Number(inviterFunded.count) || 0} 人 · ${yuan(inviterFunded.yuan)}</div></div>
      </div>
      <form id="invite-gift-form" class="filters">
        <input type="hidden" name="version" value="${esc(rule.version)}">
        <label>每人赠券（券）<input name="giftYuan" value="${esc(rule.giftYuan)}" inputmode="decimal" required style="width:110px"></label>
        <label>单人上限（券）<input name="maxYuan" value="${esc(rule.maxYuan)}" inputmode="decimal" required style="width:110px"></label>
        <button class="button blue">保存规则</button>
      </form>
      <div class="notice" style="margin:0 18px 16px">上限硬顶 ${yuan(stats.hardMaxYuan || 2000)}，只能往下调。赠券失败不会阻断新会员注册，推荐关系照常成立。</div>
    </section>`;
  }

  function resultCard() {
    if (!lastResult) return '';
    const plan = lastResult;
    const rows = plan.rows.map(row => `<tr>
      <td>${esc(row.token)}</td>
      <td>${row.memberId ? `<span class="row-name">${esc(row.name || '—')}</span><small>${esc(row.memberNo || row.memberId)}</small>` : '<span class="muted">—</span>'}</td>
      <td>${statusBadge(row.status)}</td>
      <td>${esc(row.status === 'ok' ? yuan(plan.amountYuan) : row.message || '')}</td>
    </tr>`).join('');
    return `<div class="notice ${plan.applied ? 'ok' : plan.okCount ? '' : 'amber'}" style="margin:0 18px 12px">
      ${plan.applied ? '<strong>已发放完成</strong>' : plan.okCount ? '<strong>预检结果（未写库）</strong>' : '<strong>没有可发放的行</strong>'}
      · 批次「${esc(plan.label)}」· 可发放 ${plan.okCount} 人 · 跳过 ${plan.skipCount} 行
      · 每人 ${yuan(plan.amountYuan)} · 合计 ${yuan(plan.totalYuan)}
      · 总账号 ${esc(plan.rootTextBefore)} → ${esc(plan.rootTextAfter)}
      ${plan.applied ? '' : '<span class="muted" style="display:block;margin-top:4px">确认无误后点「确认发放」，整批一个事务入账。</span>'}
    </div>
    <div class="table-wrap" style="margin:0 18px 16px"><table><thead><tr><th>名单原值</th><th>匹配会员</th><th>判定</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function grantCard() {
    const stats = grants?.stats || {};
    return `<section class="panel blue-line">
      <div class="panel-header">批量发放抵扣券<small>总账号出资 · 按名单发放，首批每人 2 万</small></div>
      <form id="root-grant-form">
        <div style="padding:14px 18px 0;display:flex;gap:20px;flex-wrap:wrap;align-items:flex-start">
          <label style="display:block;flex:1 1 320px;min-width:260px">会员名单<small style="display:block;margin:4px 0 6px">每行一个：会员编号 / 手机号 / 会员 ID；也可用逗号、顿号分隔</small>
            <textarea name="members" rows="8" style="width:100%;box-sizing:border-box" placeholder="WF3A1C7E2B9D4605A&#10;13800001111">${esc(draft.members)}</textarea></label>
          <div style="display:flex;flex-direction:column;gap:14px;flex:0 1 260px;min-width:220px">
            <label style="display:block">每人发放（券）<input name="amountYuan" value="${esc(draft.amountYuan)}" inputmode="decimal" required style="width:100%;box-sizing:border-box;margin-top:6px"></label>
            <label style="display:block">批次标签<small style="display:block;margin:4px 0 0">同一标签 + 同一会员只发一次</small><input name="label" value="${esc(draft.label)}" required maxlength="60" style="width:100%;box-sizing:border-box;margin-top:6px"></label>
            <label style="display:block">备注<input name="note" value="${esc(draft.note)}" maxlength="200" placeholder="例如：2026-12 首批种子会员" style="width:100%;box-sizing:border-box;margin-top:6px"></label>
          </div>
        </div>
        <div style="padding:14px 18px 16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <button class="button" type="submit" name="action" value="preview">预检（不写库）</button>
          <button class="button blue" type="submit" name="action" value="apply">确认发放</button>
          <span class="muted">单人单次上限 ${yuan(stats.maxYuan || 100000)} · 单批最多 ${Number(stats.limit) || 500} 人</span>
        </div>
      </form>
      <div class="notice" style="margin:0 18px 12px">这批人<strong>不等于第一级会员</strong>：名单由平台线下确认，层级关系可以稍后再建。发放后总账号余额会等额变负，恒等式照旧成立。</div>
      ${resultCard()}
    </section>`;
  }

  function batchesCard() {
    const batches = grants?.batches || [];
    const stats = grants?.stats || {};
    const rows = batches.map(row => `<tr>
      <td><span class="row-name">${esc(row.label)}</span>${row.note ? `<small>${esc(row.note)}</small>` : ''}</td>
      <td class="money">${yuan(row.unitYuan)}</td>
      <td>${Number(row.count) || 0} 人${Number(row.skipped) ? `<small>跳过 ${Number(row.skipped)} 行</small>` : ''}</td>
      <td class="money">${yuan(row.totalYuan)}</td>
      <td>${esc(row.actor || '—')}</td>
      <td>${esc(stamp(row.at))}</td>
    </tr>`).join('');
    // 标题条口径与「最近记账流水」「现金台账」一致：区间 + 区间内条数，全部条数单独提示。
    const rangeLabel = grants?.batchRangeLabel || '近三天';
    const total = Number.isFinite(grants?.batchTotal) ? grants.batchTotal : batches.length;
    const allTotal = Number.isFinite(grants?.batchAllTotal) ? grants.batchAllTotal : total;
    const more = (allTotal > total ? `，全部 ${allTotal} 批` : '') + (total > batches.length ? `，只显示最近 ${batches.length} 批` : '');
    const quick = [[3, '近三天'], [7, '近七天'], [30, '近三十天'], [0, '全部']];
    const filtered = Boolean(batchFilter.from || batchFilter.to);
    return `<details class="panel ledger-panel" id="grant-batch-panel"${batchFilter.open ? ' open' : ''}>
      <summary class="panel-header"><span>发放批次</span><small>${esc(rangeLabel)} · 共 ${total} 批${more} · 累计 ${Number(stats.grantCount) || 0} 人次 · ${yuan(stats.totalYuan)} · 点击${batchFilter.open ? '收起' : '展开'}</small></summary>
      <div class="ledger-body">
        <form class="ledger-filter" id="grant-batch-form">
          <label>开始 <input type="date" name="from" value="${esc(batchFilter.from)}"></label>
          <label>结束 <input type="date" name="to" value="${esc(batchFilter.to)}"></label>
          <button class="button blue" type="submit">查询</button>
          <span class="ledger-quick">${quick.map(([d, title]) => `<button class="button" type="button" data-batch-days="${d}"${!filtered && batchFilter.days === d ? ' data-on="1"' : ''}>${title}</button>`).join('')}</span>
          <span class="muted">日期留空＝不限时间；累计人次与金额始终是全量 · 总账号当前 ${esc(grants?.rootText || '0.0000')}</span>
        </form>
        <div class="table-wrap"><table><thead><tr><th>批次</th><th>每人</th><th>人数</th><th>合计</th><th>操作人</th><th>时间</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6">${allTotal ? '当前区间没有发放批次，换个时间或点「全部」看看。' : '还没有发放过。按名单发放后会在这里留痕，可逐批追溯。'}</td></tr>`}</tbody></table></div>
      </div>
    </details>`;
  }

  // 批次区间要跟着请求一起发给后端，否则点「近七天」只是改了本地变量、数据不会变。
  function grantQuery() {
    const params = new URLSearchParams({ limit: '200' });
    if (batchFilter.from || batchFilter.to) {
      if (batchFilter.from) params.set('from', batchFilter.from);
      if (batchFilter.to) params.set('to', batchFilter.to);
    } else {
      params.set('days', String(batchFilter.days));
    }
    return params.toString();
  }

  // 折叠标题条与快捷区间。渲染会整块重绘，状态记在 batchFilter 里。
  document.addEventListener('click', async event => {
    const summary = event.target.closest?.('#grant-batch-panel>summary');
    if (summary) { batchFilter.open = !summary.parentElement.open; return; }
    const quick = event.target.closest?.('[data-batch-days]');
    if (!quick) return;
    batchFilter.days = Number(quick.dataset.batchDays) || 0;
    batchFilter.from = '';
    batchFilter.to = '';
    batchFilter.open = true;
    await refresh();
  });

  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form) return;
    if (form.id === 'invite-gift-form') {
      event.preventDefault();
      if (busy) return;
      busy = true;
      try {
        const data = Object.fromEntries(new FormData(form));
        await api('invite-reward', 'PUT', { version: Number(data.version), giftYuan: String(data.giftYuan || '').trim(), maxYuan: String(data.maxYuan || '').trim() });
        toast('邀请赠券规则已保存');
        await refresh();
      } catch (error) {
        toast(error.message);
      } finally {
        busy = false;
      }
      return;
    }
    if (form.id === 'grant-batch-form') {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      const nextFrom = String(data.from || ''), nextTo = String(data.to || '');
      batchFilter.from = nextFrom;
      batchFilter.to = nextTo;
      // 两端都留空＝不限时间，与表单上的提示保持一致
      if (!nextFrom && !nextTo) batchFilter.days = 0;
      batchFilter.open = true;
      await refresh();
      return;
    }
    if (form.id !== 'root-grant-form') return;
    event.preventDefault();
    if (busy) return;
    const data = Object.fromEntries(new FormData(form));
    const action = event.submitter?.value || 'preview';
    const payload = {
      members: String(data.members || ''),
      amountYuan: String(data.amountYuan || '').trim(),
      label: String(data.label || '').trim(),
      note: String(data.note || '').trim()
    };
    Object.assign(draft, payload);
    busy = true;
    try {
      if (action === 'preview') {
        lastResult = await api('root-grants/preview', 'POST', payload);
        await refresh();
        return;
      }
      const plan = await api('root-grants/preview', 'POST', payload);
      if (!plan.okCount) {
        lastResult = plan;
        await refresh();
        toast('没有可发放的行，请看预检结果');
        return;
      }
      // 真正的钱出去之前再问一次：金额 × 人数是唯一不可撤销的动作
      if (!confirm('确认从总账号发放？\n\n批次：' + plan.label + '\n可发放：' + plan.okCount + ' 人（跳过 ' + plan.skipCount + ' 行）\n每人：' + yuan(plan.amountYuan) + '\n合计：' + yuan(plan.totalYuan) + '\n总账号余额：' + plan.rootTextBefore + ' → ' + plan.rootTextAfter)) {
        lastResult = plan;
        await refresh();
        toast('已取消，未发放');
        return;
      }
      lastResult = await api('root-grants', 'POST', payload);
      await refresh();
      toast(lastResult.applied ? '已发放 ' + lastResult.okCount + ' 人 · 合计 ' + yuan(lastResult.totalYuan) : '没有可发放的行');
    } catch (error) {
      toast(error.message);
    } finally {
      busy = false;
    }
  });

  return {
    grantQuery,
    render({ gift: giftView, grants: grantView } = {}) {
      gift = giftView;
      grants = grantView;
      return giftCard() + grantCard() + batchesCard();
    }
  };
}
