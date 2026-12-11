const currentModel = 'consumer-promotion-v3';
export const legacyLotteryFields = {
  days: '新团采用每日拼团时间，此项不参与场次截止计算',
  rewardCurrency: '旧固定奖励设置，新模型不使用',
  winnerReward: '旧固定奖励设置，新模型自动计算中奖积分',
  loserReward: '旧固定奖励设置，新模型自动计算原账户返还',
  referralElectronicCurrency: '旧式推荐奖励已移除，新模型不使用',
  referralWalletCurrency: '旧式推荐奖励已移除，新模型不使用'
};
const dateLabels = { startAt: '促销开始时间', endAt: '促销结束时间' };
const needsDates = form => control(form,'ruleModel')?.value === currentModel && control(form,'state')?.value === 'normal';
const parts = ['year', 'month', 'day', 'time'];
const name = (key, part) => key + '_' + part;
const control = (form, key) => form.elements.namedItem(key);

export function splitLotteryDate(value) {
  const time = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return { year: '', month: '', day: '', time: '' };
  const text = new Date(time + 8 * 3600000).toISOString();
  return { year: text.slice(0, 4), month: text.slice(5, 7), day: text.slice(8, 10), time: text.slice(11, 16) };
}
export function serializeLotteryDate(values, original = '', label = '活动时间') {
  const data = Object.fromEntries(parts.map(p => [p, String(values[p] || '').trim()]));
  if (parts.every(p => !data[p])) return '';
  if (parts.some(p => !data[p])) throw Error('请完整填写' + label + '的年、月、日和时间');
  if (!/^\d{4}$/.test(data.year) || Number(data.year) < 1900 || !/^\d{1,2}$/.test(data.month) || !/^\d{1,2}$/.test(data.day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.time)) throw Error(label + '格式不正确');
  data.month = data.month.padStart(2, '0'); data.day = data.day.padStart(2, '0');
  const local = `${data.year}-${data.month}-${data.day}T${data.time}`, result = local + ':00+08:00';
  if (!Number.isFinite(Date.parse(result)) || new Date(Date.parse(result) + 8 * 3600000).toISOString().slice(0, 16) !== local) throw Error(label + '日期无效，请检查年月日');
  const old = splitLotteryDate(original);
  return original && parts.every(p => data[p] === old[p]) ? original : result;
}
export function lotteryDateField(key, value, esc) {
  const label = dateLabels[key], data = splitLotteryDate(value);
  const options = (part, count) => '<option value="">—</option>' + Array.from({ length: count }, (_, i) => {
    const v = String(i + 1).padStart(2, '0'); return `<option value="${v}" ${data[part] === v ? 'selected' : ''}>${i + 1}</option>`;
  }).join('');
  return `<div class="manage-field lottery-date-field"><span>${label}</span><div class="lottery-date-inputs" role="group" aria-label="${label}">
    <label class="lottery-date-part"><span>年</span><input name="${name(key,'year')}" aria-label="${label}年" type="number" inputmode="numeric" min="1900" max="9999" step="1" placeholder="年" value="${esc(data.year)}"></label>
    <label class="lottery-date-part"><span>月</span><select name="${name(key,'month')}" aria-label="${label}月">${options('month',12)}</select></label>
    <label class="lottery-date-part"><span>日</span><select name="${name(key,'day')}" aria-label="${label}日">${options('day',31)}</select></label>
    <label class="lottery-date-part"><span>时间</span><input name="${name(key,'time')}" aria-label="${label}时间" type="time" step="60" value="${esc(data.time)}"></label>
    </div><small>北京时间 · 24小时制</small></div>`;
}
export function lotteryLegacyHint(key, esc) {
  return legacyLotteryFields[key] ? `<small data-lottery-legacy-note hidden>${esc(legacyLotteryFields[key])}</small>` : '';
}
export function initializeLotteryForm(form, row) {
  form.lotteryState = { original: row, previousModel: '' };
  refreshLotteryForm(form);
}
export function refreshLotteryForm(form) {
  const state = form.lotteryState;
  if (!state) return;
  // 推荐权益在新模型下是有效开关：direct = 未中奖直推即时兑换，off = 不发放。不再强制置为 off。
  const model = control(form,'ruleModel')?.value, current = model === currentModel;
  for (const [key, hint] of Object.entries(legacyLotteryFields)) {
    const element = control(form,key); if (!element) continue;
    element.disabled = current; element.title = current ? hint : '';
    const field = element.closest('.manage-field');
    field?.classList.toggle('lottery-legacy-disabled',current);
    field?.setAttribute('aria-disabled',String(current));
    const note = field?.querySelector('[data-lottery-legacy-note]'); if (note) note.hidden = !current;
  }
  const required = needsDates(form);
  for (const key of Object.keys(dateLabels)) for (const part of parts) {
    const element = control(form,name(key,part)); if (element) element.required = required;
  }
  state.previousModel = model;
}
export function collectLotteryInput(form, input) {
  const result = { ...input }, state = form.lotteryState;
  if (!state) return result;
  // Native FormData omits disabled fields. Preserve their displayed values;
  // numeric conversion still happens in the shared manager after this step.
  if (control(form,'ruleModel')?.value === currentModel) {
    for (const key of Object.keys(legacyLotteryFields)) {
      const element = control(form,key); if (element) result[key] = element.value;
    }
  }
  for (const [key,label] of Object.entries(dateLabels)) {
    const values = Object.fromEntries(parts.map(part => [part,control(form,name(key,part))?.value || '']));
    result[key] = serializeLotteryDate(values,state.original[key],label);
    for (const part of parts) delete result[name(key,part)];
    if (needsDates(form) && !result[key]) throw Error('请完整填写' + label);
  }
  if (result.startAt && result.endAt && Date.parse(result.endAt) <= Date.parse(result.startAt)) throw Error('促销结束时间须晚于开始时间');
  return result;
}
