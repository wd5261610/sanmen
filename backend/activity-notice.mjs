// 活动公示里的「活动时间」只在后台维护：后台填什么，小程序就原样显示什么。
// 平台后台入口：商城配置 → 活动公示（settings/activity）。
export const DEFAULT_ACTIVITY_PERIOD = '2026.8.13–9.12';
export const ACTIVITY_PERIOD_MAX = 60;

export function activityNotice(store) {
  const saved = store.setting('activity');
  const period = typeof saved?.period === 'string' ? saved.period.trim() : '';
  return { period: period.slice(0, ACTIVITY_PERIOD_MAX) };
}

// 首次启动给一个与当前对外公示一致的默认值，后台打开就是线上正在显示的时间。
export function ensureActivityNotice(store) {
  if (store.setting('activity') === null) store.setting('activity', { period: DEFAULT_ACTIVITY_PERIOD });
}
