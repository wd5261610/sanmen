/**
 * 邀请赠券（分层出资，2026-11-29 v4）
 *
 * 口径：新会员扫邀请码注册时，一级（总账号直接邀请）由总账号出资；
 * 二级及以下由**邀请人本人**从抵扣券账户扣 200 送出，可用券不足则本次不发、注册照常。
 * 每次金额固定（后台可调 giftYuan，硬顶 2000），不再由会员自填、也不再预冻结。
 *
 * 注意：本页目前没有挂到平台菜单上，实际入口是「渔洲易选总账号」页的权益发行面板
 * （platform/issuance.mjs）。保留此文件只为兼容旧链接，规则文案必须与 issuance.mjs 保持一致。
 */
export function createInviteRewardPage({ api, esc, toast, refresh }) {
  let overview = null;
  let saving = false;

  const money = value => '¥' + Number(value || 0).toFixed(2);
  const stamp = iso => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '—');

  function ruleCard(rule, stats) {
    return `<section class="panel">
      <div class="panel-header">当前规则<small>改动只影响之后设置的赠券额度</small></div>
      <div class="detail-grid" style="padding:0 18px 6px">
        <div class="detail-field"><label>出资方</label><div>第一级：总账号；第二级及以下：邀请人本人抵扣券账户</div></div>
        <div class="detail-field"><label>单次上限</label><div><strong>${money(rule.maxYuan)}</strong> 抵扣券（硬上限 ${money(stats.hardMaxYuan)}）</div></div>
        <div class="detail-field"><label>发放对象</label><div>新会员（扫码注册并绑定推荐人）</div></div>
        <div class="detail-field"><label>次数</label><div>同一新会员只能领一次</div></div>
        <div class="detail-field"><label>已发</label><div>${Number(stats.issuedCount) || 0} 人 · 合计 ${money(stats.issuedYuan)}</div></div>
        <div class="detail-field"><label>最近发放</label><div>${esc(stamp(stats.lastIssuedAt))}</div></div>
      </div>
      <div class="notice" style="margin:0 18px 16px">
        每次邀请固定 ${money(rule.giftYuan || 0)} 券，老会员不再自填金额、也不预冻结。
        邀请人可用券不足时本次不发券，但新会员注册与推荐关系照常成立。
      </div>
    </section>`;
  }

  function formCard(rule, stats) {
    return `<section class="panel">
      <div class="panel-header">修改单次上限</div>
      <form id="invite-reward-form" class="filters">
        <label>单次赠券上限（券，1–${Number(stats.hardMaxYuan) || 2000}）<input name="maxYuan" value="${esc(rule.maxYuan)}" inputmode="decimal" required style="width:110px"></label>
        <button class="button blue" ${saving ? 'disabled' : ''}>保存规则</button>
      </form>
      <div class="notice" style="margin:0 18px 16px">
        只能往下调（最高 ${money(stats.hardMaxYuan || 2000)}）。已冻结的额度不受影响，上限收紧后新设置的额度才会被限制。
      </div>
    </section>`;
  }

  function recentCard(recent) {
    const rows = recent.map(row => `<tr>
      <td><span class="row-name">${esc(row.inviterName)}</span><small>${esc(row.inviterId)}</small></td>
      <td><span class="row-name">${esc(row.inviteeName)}</span><small>${esc(row.inviteeId)}</small></td>
      <td class="money">${money(row.amountYuan)}</td>
      <td>${esc(stamp(row.at))}</td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">最近发放记录 <small>${recent.length} 条</small></div>
      <div class="table-wrap">
        <table><thead><tr><th>邀请人（出资）</th><th>新会员</th><th>赠券</th><th>发放时间</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="muted">暂无发放记录。邀请人设置额度后，新会员扫码注册会出现在这里。</td></tr>'}</tbody></table>
      </div>
    </section>`;
  }

  async function render() {
    overview = await api('invite-reward');
    return `<div class="heading"><div><h1>邀请赠券</h1><p>邀请人出资：老会员设额度并冻结抵扣券，新会员扫码注册后到账。</p></div><button class="button" data-ir-refresh>刷新</button></div>
      ${ruleCard(overview.rule, overview.stats)}
      ${formCard(overview.rule, overview.stats)}
      ${recentCard(overview.recent)}`;
  }

  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form || form.id !== 'invite-reward-form') return;
    event.preventDefault();
    if (saving) return;
    saving = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      await api('invite-reward', 'PUT', { version: overview.rule.version, maxYuan: String(data.maxYuan || '').trim() });
      toast('邀请赠券规则已保存');
      await refresh();
    } catch (error) {
      toast(error.message);
    } finally {
      saving = false;
    }
  });

  document.addEventListener('click', event => {
    if (event.target.closest('[data-ir-refresh]')) refresh();
  });

  return { render };
}
