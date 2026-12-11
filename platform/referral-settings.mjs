/**
 * 好物优选分账规则页
 *
 * 只开放「间推解锁门槛」一项：直推 25% / 间推 25%（计量兑付）/ 平台 75% 与两级层级
 * 都写死在 backend/discover-referral.mjs，这里只展示不可改，避免后台被改成多级分销。
 *
 * 门槛口径：间推 A 本人「好物优选」累计实付**现金**达标后，才允许把计量值兑成消费券。
 * 填 0 即关闭门槛 —— 任何间推都能兑，但兑付仍要花 A 自己的算力积分，平台不多出一分钱。
 * 改门槛只影响之后的新订单：历史 skipped 记录不追溯补发（要补必须走总账号手工发放并留痕）。
 */
export function createReferralSettingsPage({ api, esc, toast, refresh }) {
  let view = null, error = '', busy = false;

  const pct = bps => (Number(bps) / 100).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1') + '%';
  const yuan = cents => (Number(cents) / 100).toFixed(2).replace(/\.00$/, '');

  function thresholdText() {
    if (!view) return '—';
    return view.enabled ? '累计实付现金满 ' + esc(yuan(view.unlockCents)) + ' 元' : '不设门槛（已关闭）';
  }

  function formHTML() {
    return `<section class="panel blue-line">
      <div class="panel-header">间推解锁门槛<small>只影响之后的新订单</small></div>
      <form id="referral-rule-form" class="filters" style="align-items:flex-end;flex-wrap:wrap">
        <label>门槛金额（元）<input name="unlockYuan" type="number" min="0" step="0.01" style="width:160px" value="${esc(yuan(view.unlockCents))}" ${busy ? 'disabled' : ''}></label>
        <button class="button blue" type="submit" ${busy ? 'disabled' : ''}>保存门槛</button>
        <button class="button" type="button" data-referral-off ${busy ? 'disabled' : ''}>设为 0（关闭门槛）</button>
        <button class="button" type="button" data-referral-default ${busy ? 'disabled' : ''}>恢复默认 ${esc(yuan(view.defaultUnlockCents))} 元</button>
      </form>
      <div class="notice" style="margin:0 20px 20px">门槛只认「好物优选」专区的<b>现金实付</b>（不含运费、不含券抵扣、不含其它板块消费）。填 0 后间推不再受消费额限制，但兑付仍从 A 本人的算力积分扣，平台零现金支出。</div>
    </section>`;
  }

  // 表单与按钮：提交、设为 0、恢复默认。监听必须挂在 return 之前，否则永远不执行。
  document.addEventListener('submit', async event => {
    if (event.target.id !== 'referral-rule-form') return;
    event.preventDefault();
    const value = String(new FormData(event.target).get('unlockYuan') || '').trim();
    await save(value);
  });

  document.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button || !view) return;
    if (button.dataset.referralOff !== undefined) {
      if (!window.confirm('关闭后，任何会员的间推计量都能兑成消费券（仍扣本人算力积分）。确定关闭门槛？')) return;
      await save('0');
    } else if (button.dataset.referralDefault !== undefined) {
      await save(yuan(view.defaultUnlockCents));
    }
  });

  return {
    async render() {
      try {
        view = await api('referral-rule');
        error = '';
      } catch (e) {
        return `<div class="notice error">${esc(e.message)} <button class="button" data-refresh>重试</button></div>`;
      }
      const rows = [
        ['直推（第一级）', pct(view.directBps) + ' 的奖励池', '即时发放消费券，不卡门槛'],
        ['间推（第二级）', pct(view.indirectBps) + ' 的奖励池', '只作计量值：由本人算力积分 1:1 兑成消费券'],
        ['平台留存', pct(view.platformBps) + ' 的奖励池', '奖励池扣除直推后的余额'],
        ['层级', '最多 ' + view.levels + ' 级', '写死在代码里，后台不可调']
      ].map(([name, value, note]) => `<tr><td><strong>${esc(name)}</strong></td><td>${esc(value)}</td><td class="muted">${esc(note)}</td></tr>`).join('');

      return `<div class="heading"><div><h1>好物优选分账规则</h1><p>广告推广奖励的分配口径：比例写死，只开放间推解锁门槛。</p></div></div>
        ${error ? `<div class="notice error">${esc(error)}</div>` : ''}
        <section class="panel"><div class="panel-header">当前生效<small>更新于 ${esc((view.updatedAt || '').replace('T', ' ').slice(0, 16) || '默认值')}</small></div>
          <div class="detail-grid" style="padding:20px">
            <div class="detail-field"><label>间推解锁门槛</label><div>${thresholdText()}</div></div>
            <div class="detail-field"><label>默认门槛</label><div>${esc(yuan(view.defaultUnlockCents))} 元</div></div>
            <div class="detail-field"><label>最近修改人</label><div>${esc(view.updatedBy || '未修改过')}</div></div>
            <div class="detail-field"><label>历史因门槛未发</label><div>${view.skippedCount} 笔 · ${esc(yuan(view.skippedCents))} 元</div></div>
          </div>
        </section>
        ${formHTML()}
        <section class="panel"><div class="panel-header">分账比例<small>不可通过后台修改</small></div>
          <div class="table-wrap"><table><thead><tr><th>角色</th><th>分得</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table></div>
        </section>
        <div class="notice">历史因门槛未发的记录不会自动补发：那些订单当时的推荐人确实没达标，事后改门槛补发等于凭空多一笔支出。确需补偿请走「渔洲易选总账号 → 权益发行」手工发放并留痕。</div>`;
    }
  };

  async function save(unlockYuan) {
    if (!view || busy) return;
    busy = true;
    try {
      const next = await api('referral-rule', 'PUT', { unlockYuan, revision: view.revision });
      view = next;
      toast(next.enabled ? '间推门槛已设为 ' + yuan(next.unlockCents) + ' 元' : '已关闭间推门槛');
      error = '';
    } catch (e) {
      error = e.message;
      toast(e.message);
    } finally {
      busy = false;
      await refresh();
    }
  }
}
