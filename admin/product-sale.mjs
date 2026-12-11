const consumptionProductIds = ['gift-2000', 'gift-5000', 'gift-10000'];
const isConsumption = row => consumptionProductIds.includes(row.id) || row.placement === 'savings';
const isSpecial = row => row.id === 'gift-partner' || row.placement === 'gifts';
// 2026-11-26：特惠套餐开放逐款设置支付比例（0–50%，默认 0 = 100% 现金），
// 与自营专区共用同一套弹窗与校验，只是标题和说明文案按专区区分。
export const canConfigurePayment = row => isConsumption(row) || isSpecial(row) || row.placement === 'discover';
// 好物优选只认「商家让利比例」：券比例恒等于让利 ÷ 2，后台不再手填券比例。
export const rebatePercent = row => {
  const bps = Number(row?.rebateBps);
  const valid = Number.isInteger(bps) && bps >= 500 && bps <= 3500;
  return (valid ? bps : 1000) / 100;
};
export function electronicPercent(row) {
  // 特惠套餐未配置时是 0（全额现金），不能落进下面「老商品按抵扣额反推」的兜底，否则会算出 50。
  if (isSpecial(row)) {
    const value = Number(row?.electronicPercent);
    return Number.isInteger(value) && value > 0 ? Math.min(value, 100) : 0;
  }
  // 自营专区与好物优选同口径（2026-12-10）：券比例 = 让利 ÷ 2。
  if (isConsumption(row) || row?.placement === 'discover') return rebatePercent(row) / 2;
  const legacy = !isConsumption(row) && Number(row.memberPrice) > 0 && row.deduction !== '' && row.deduction != null ? Number(row.deduction) / Number(row.memberPrice) * 100 : 50;
  return row.electronicPercent === '' || row.electronicPercent == null ? Math.round(legacy) : Number(row.electronicPercent);
}
/** 特惠套餐的消费券比例；未配置按 0 */
export function consumptionPercent(row) {
  const value = Number(row?.consumptionPercent);
  return Number.isInteger(value) && value > 0 ? Math.min(value, 100) : 0;
}
/** 特惠套餐直推两段比例（%）：转消费券 / 转抵扣券，各 0–30 */
export function boostPercent(row, key) {
  const value = Number(row?.[key]);
  return Number.isInteger(value) && value > 0 ? Math.min(value, 30) : 0;
}
export function paymentRatioText(row) {
  if (!canConfigurePayment(row)) return '按所属专区规则';
  if (!isSpecial(row)) {
    const rebate = rebatePercent(row);
    return `让利 ${rebate}% · 抵扣券 ${rebate / 2}% · 现金 ${100 - rebate / 2}%`;
  }
  const percent = electronicPercent(row);
  if (isSpecial(row)) {
    const c = consumptionPercent(row);
    if (!percent && !c) return '现金 100%';
    return `抵扣券 ${percent}% · 消费券 ${c}% · 现金 ${100 - percent - c}%`;
  }
  return percent ? `抵扣券 ${percent}% · 现金 ${100 - percent}%` : '现金 100%';
}
export function paymentRatioHTML(row, esc) {
  if (!canConfigurePayment(row)) return '<span class="product-payment-ratio">按所属专区规则</span>';
  if (!isSpecial(row)) {
    const rebate = rebatePercent(row);
    return `<span class="product-payment-ratio">让利 ${esc(rebate)}%<br>抵扣券 ${esc(rebate / 2)}% · 现金 ${esc(100 - rebate / 2)}%</span>`;
  }
  const percent = electronicPercent(row);
  if (isSpecial(row)) {
    const c = consumptionPercent(row);
    if (!percent && !c) return '<span class="product-payment-ratio">现金 100%</span>';
    return `<span class="product-payment-ratio">抵扣券 ${esc(percent)}% · 消费券 ${esc(c)}%<br>现金 ${esc(100 - percent - c)}%</span>`;
  }
  if (!percent) return '<span class="product-payment-ratio">现金 100%</span>';
  return `<span class="product-payment-ratio">抵扣券 ${esc(percent)}%<br>现金 ${esc(100 - percent)}%</span>`;
}
export function paymentFields(row, esc, fieldClass = 'field') {
  const percent = electronicPercent(row);
  if (!canConfigurePayment(row)) return `<input type="hidden" name="electronicPercent" value="${esc(percent)}"><p class="product-payment-note ${fieldClass} wide">此商品沿用所属专区付款规则。</p>`;
  const special = isSpecial(row);
  // 自营专区与好物优选同口径（2026-12-10）：只填让利比例，券比例自动 = 让利 ÷ 2，现金 = 100 − 券比例。
  if (!special) {
    const rebate = rebatePercent(row);
    return `<label class="${fieldClass}">让利比例（%）<input name="rebatePercent" aria-label="让利比例" type="number" min="5" max="35" step="1" value="${esc(rebate)}" required></label><label class="${fieldClass}">买家抵扣券比例（%）<input name="electronicPercentView" aria-label="买家抵扣券比例" type="number" value="${esc(rebate / 2)}" readonly tabindex="-1"></label><label class="${fieldClass}">买家现金比例（%）<input name="cashPercentView" aria-label="买家现金比例" type="number" value="${esc(100 - rebate / 2)}" readonly tabindex="-1"></label><p class="product-payment-note ${fieldClass} wide">让利比例 5%–35%，让利额一分为二：一半自动转为买家抵扣券，一半进入推广奖励池（直推 25%、平台留存 75%）。券与现金比例由让利推导，不可手改。自营专区与好物优选同一口径；已提交订单沿用原快照。</p>`;
  }
  if (special) {
    const ePercent = percent, cPercent = consumptionPercent(row);
    const cash = Math.max(0, 100 - ePercent - cPercent);
    const xfq = boostPercent(row, 'boostPercentXfq'), cny = boostPercent(row, 'boostPercentCny');
    return `<label class="${fieldClass}">特惠套餐抵扣券比例（%）<input name="electronicPercent" aria-label="特惠套餐抵扣券比例" type="number" min="0" max="100" step="1" value="${esc(ePercent)}" required></label><label class="${fieldClass}">特惠套餐消费券比例（%）<input name="consumptionPercent" aria-label="特惠套餐消费券比例" type="number" min="0" max="100" step="1" value="${esc(cPercent)}" required></label><label class="${fieldClass}">现金比例（%，自动补足）<input name="cashPercent" aria-label="特惠套餐现金比例" type="number" value="${esc(cash)}" readonly tabindex="-1"></label><p class="product-payment-note ${fieldClass} wide">三项合计 100%：抵扣券 + 消费券可以到 100%（即完全不用现金），现金由前两项自动补足。包含配送运费；已提交订单沿用原比例。券在收款到账后扣减，退款原路回补。</p><label class="${fieldClass}">直推奖 · 转消费券（%）<input name="boostPercentXfq" aria-label="直推奖转消费券比例" type="number" min="0" max="30" step="1" value="${esc(xfq)}"></label><label class="${fieldClass}">直推奖 · 转抵扣券（%）<input name="boostPercentCny" aria-label="直推奖转抵扣券比例" type="number" min="0" max="30" step="1" value="${esc(cny)}"></label><p class="product-payment-note ${fieldClass} wide">下级买这款套餐并履约后，推荐人按订单金额的这两个比例，用自己的算力积分即时兑成消费券 / 抵扣券。两段合计不超过 30%；两项都填 0 = 不发直推奖。</p>`;
  }
  // 走到这里说明是特惠套餐（前面的 !special 已覆盖自营专区与好物优选），不应再有第四种分支。
  return '';
}
export function bindPaymentFields(root) {
  root.addEventListener('input', e => {
    if (!['electronicPercent', 'walletPercent', 'cashPercent', 'consumptionPercent'].includes(e.target.name)) return;
    const form = e.target.form; if (!form) return;
    const cash = form.elements.namedItem('cashPercent');
    if (!cash) return;
    const read = key => { const el = form.elements.namedItem(key); return el && el.value !== '' ? Number(el.value) : 0; };
    // 特惠套餐三栏：现金 = 100 − 抵扣券 − 消费券，自动补足、只读展示
    if (form.elements.namedItem('consumptionPercent')) {
      cash.value = String(Math.max(0, 100 - read('electronicPercent') - read('consumptionPercent')));
      return;
    }
    const other = form.elements.namedItem(e.target.name === 'electronicPercent' ? (form.elements.namedItem('walletPercent') ? 'walletPercent' : 'cashPercent') : 'electronicPercent');
    if (!other) return;
    other.value = e.target.value !== '' && e.target.validity.valid ? 100 - Number(e.target.value) : '';
  });
  // 好物优选：改让利比例时，券/现金比例跟着联动展示（只读）
  root.addEventListener('input', e => {
    if (e.target.name !== 'rebatePercent') return;
    const form = e.target.form; if (!form) return;
    const value = Number(e.target.value);
    const valid = Number.isFinite(value) && e.target.validity.valid && value >= 5 && value <= 35;
    const electronic = form.elements.namedItem('electronicPercentView'), cash = form.elements.namedItem('cashPercentView');
    if (electronic) electronic.value = valid ? value / 2 : '';
    if (cash) cash.value = valid ? 100 - value / 2 : '';
  });
}
export function refreshPaymentFields(form, row, esc, fieldClass = 'field') {
  const host = form.querySelector('[data-product-payment-fields]');
  if (!host) return;
  const value = form.elements.namedItem('electronicPercent')?.value;
  const rebate = form.elements.namedItem('rebatePercent')?.value;
  const next = { ...row, placement: form.elements.namedItem('placement')?.value || row.placement };
  if (value !== undefined && value !== '') next.electronicPercent = Number(value);
  if (rebate !== undefined && rebate !== '') next.rebateBps = Math.round(Number(rebate) * 100);
  host.innerHTML = paymentFields(next, esc, fieldClass);
}
export function installProductSaleEditor({ api, esc, onSaved, onError }) {
  bindPaymentFields(document);
  const dialog = document.createElement('dialog'); dialog.id = 'product-sale-dialog'; dialog.className = 'product-sale-dialog';
  dialog.innerHTML = '<header><h2>调整支付比例</h2><button type="button" data-sale-close aria-label="关闭支付比例">×</button></header><form><p class="product-sale-name"></p><div class="product-sale-fields"></div><p class="product-sale-error" role="alert"></p><footer><button type="button" class="button" data-sale-close>取消</button><button type="submit" class="button primary blue">保存比例</button></footer></form>';
  document.body.append(dialog);
  let product, busy = false;
  const get = id => api('entities/products/' + encodeURIComponent(id));
  const save = (id, body) => api('entities/products/' + encodeURIComponent(id) + '/sale-settings', 'POST', body);
  dialog.addEventListener('click', e => { if (e.target.closest('[data-sale-close]') && !busy) dialog.close(); });
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  dialog.querySelector('form').addEventListener('submit', async e => {
    e.preventDefault(); e.stopPropagation(); if (busy) return;
    busy = true; const submit = dialog.querySelector('[type="submit"]'); submit.disabled = true; dialog.querySelector('.product-sale-error').textContent = '';
    try {
      const fields = new FormData(e.target);
      // 好物优选提交让利比例（基点）；自营专区仍提交券/现金比例
      const body = fields.get('rebatePercent') !== null && fields.get('rebatePercent') !== undefined
        ? { version: product.version, rebateBps: Math.round(Number(fields.get('rebatePercent')) * 100) }
        : { version: product.version, electronicPercent: Number(fields.get('electronicPercent')), cashPercent: Number(fields.get('cashPercent')) };
      await save(product.id, body);
      dialog.close(); await onSaved('支付比例已保存，之后提交的新订单使用新比例');
    } catch (e) { dialog.querySelector('.product-sale-error').textContent = e.message; }
    finally { busy = false; submit.disabled = false; }
  });
  return {
    async open(id) {
      product = await get(id); if (!canConfigurePayment(product)) throw Error('支付比例设置用于自营专区、特惠套餐或好物优选商品');
      dialog.querySelector('h2').textContent = isConsumption(product) ? '调整自营专区让利比例' : isSpecial(product) ? '调整特惠套餐支付比例' : '调整商家让利比例';
      dialog.querySelector('.product-sale-name').textContent = product.name;
      dialog.querySelector('.product-sale-fields').innerHTML = paymentFields(product, esc, 'product-payment-field');
      dialog.querySelector('.product-sale-error').textContent = ''; if (!dialog.open) dialog.showModal();
    },
    async toggle(id, button) {
      if (button.disabled) return; button.disabled = true;
      try { const row = await get(id); const status = row.status === 'normal' ? 'hidden' : 'normal'; await save(id, { version: row.version, status }); await onSaved(status === 'normal' ? '商品已上架' : '商品已下架'); }
      catch (e) { onError(e); } finally { button.disabled = false; }
    }
  };
}
