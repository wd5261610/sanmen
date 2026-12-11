const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export function sxfSettingsView(data) {
  const huifu = data.huifu || {};
  const enabled = !huifu.enabled && data.mode === 'suixingpay';
  return `<section class="panel form-card"><h2>收款设置</h2><form id="sxf-settings-form"><div class="form-grid">
    <label>收款方式<select name="mode"><option value="default">原在线支付</option><option value="suixingpay" ${enabled ? 'selected' : ''}>随行付</option><option value="huifu" ${huifu.enabled ? 'selected' : ''}>汇付</option></select></label>
    </div><div class="form-grid" data-sxf-fields ${enabled ? '' : 'hidden style="display:none"'}>
    <label>随行付机构号<input name="orgId" maxlength="40" value="${esc(data.orgId)}"></label>
    <label>平台随行付商户编号<input name="mno" inputmode="numeric" maxlength="15" value="${esc(data.mno)}"></label>
    <label>随行付机构私钥<textarea name="privateKey" autocomplete="off" spellcheck="false" maxlength="8192" rows="3" placeholder="${data.hasPrivateKey ? '不用更换就留空' : '粘贴与机构号配套的 RSA 私钥（PEM 或 Base64）'}"></textarea></label>
    </div><div class="form-grid" data-huifu-fields ${huifu.enabled ? '' : 'hidden style="display:none"'}>
    <label>汇付系统号<input name="sysId" maxlength="32" value="${esc(huifu.sysId)}"></label>
    <label>汇付产品号<input name="productId" maxlength="32" value="${esc(huifu.productId)}"></label>
    <label>平台汇付商户号<input name="huifuMno" maxlength="32" value="${esc(huifu.mno)}"></label>
    <small>汇付 API 密钥由服务器管理员一次配置。退款在原售后入口操作，无需另外设置。</small>
    </div><p>这是平台默认收款方式。商家独立收款在「商家入驻」的商家详情里设置。已发起支付的订单不变。</p>
    <button class="button primary" type="submit">保存收款方式</button></form></section>`;
}

export function bindSxfSettings(api, render, toast) {
  document.addEventListener('change', event => {
    const field = event.target;
    if (field.form?.id !== 'sxf-settings-form' || field.name !== 'mode') return;
    const section = field.form.querySelector('[data-sxf-fields]');
    section.hidden = field.value !== 'suixingpay';
    section.style.display = section.hidden ? 'none' : '';
    const huifu = field.form.querySelector('[data-huifu-fields]');
    huifu.hidden = field.value !== 'huifu';
    huifu.style.display = huifu.hidden ? 'none' : '';
  });
  document.addEventListener('submit', async event => {
    const form = event.target;
    if (form.id !== 'sxf-settings-form') return;
    event.preventDefault();
    if (form.dataset.busy) return;
    const { mode, orgId, mno, privateKey, sysId, productId, huifuMno } = Object.fromEntries(new FormData(form));
    form.dataset.busy = '1';
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await api('suixingpay', 'POST', mode === 'huifu' ? { mode, sysId, productId, mno: huifuMno } : mode === 'suixingpay' && (orgId || mno || privateKey) ? { mode, orgId, mno, privateKey } : { mode });
      toast('收款方式已保存');
      await render();
    } catch (error) { toast(error.message); }
    finally { delete form.dataset.busy; button.disabled = false; }
  });
}
