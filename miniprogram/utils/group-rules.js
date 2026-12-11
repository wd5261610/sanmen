const designNotice = require('../data/activity-notice');

// 活动时间由后台「商城配置 → 活动公示」维护，这里只做透传；后台没填时沿用文案里的默认值。
function period(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, 60) : designNotice.date;
}

// Public wording is independent of frozen payment and reward policies.
function notice(rule, activityPeriod) {
  return { ...designNotice, date: period(activityPeriod), rules: designNotice.rules.map(rule => ({ ...rule })) };
}

module.exports = { notice, period };
