function accountText(value) { return Number(value || 0).toFixed(4).replace(/(\.\d{2}.*?)0+$/, '$1'); }
// Round the four-decimal quantity using integer units; display never changes the account.
function reportingPointsDisplay(value) {
  const match = /^(\d+)(?:\.(\d{1,4}))?$/.exec(String(value == null ? 0 : value));
  if (!match) return '—';
  const units = Number(match[1]) * 10000 + Number((match[2] || '').padEnd(4, '0'));
  if (!Number.isSafeInteger(units) || units > 1000000000000) return '—';
  const hundredths = Math.floor((units + 50) / 100);
  return Math.floor(hundredths / 100) + '.' + String(hundredths % 100).padStart(2, '0');
}
module.exports = { accountText, reportingPointsDisplay };
