// Account balances support four decimals; order prices remain integer cents.
export const accountScale = 10000;
export function accountUnits(value = 0) {
  if (!['string', 'number'].includes(typeof value) || !/^\d+(\.\d{1,4})?$/.test(String(value))) throw Object.assign(new Error('账户金额须为非负数，最多四位小数'), { status: 400 });
  const [whole, fraction = ''] = String(value).split('.');
  const units = Number(whole) * accountScale + Number(fraction.padEnd(4, '0'));
  if (!Number.isSafeInteger(units) || units > 1000000000000) throw Object.assign(new Error('账户金额超限'), { status: 409 });
  return units;
}
export function formatAccount(value) {
  const units = accountUnits(value);
  return Math.floor(units / accountScale) + '.' + String(units % accountScale).padStart(4, '0').replace(/0+$/, '').padEnd(2, '0');
}
