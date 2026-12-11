/**
 * 后台日期区间：统一按北京时间自然日切分。
 *
 * 为什么要单独一个模块：库里所有时间戳（postedAt / paidAt / at / createdAt）都是 UTC ISO 串，
 * 而运营看的是北京时间。直接比字符串或按 UTC 切日，凌晨那段会被算到前一天 —— 曾经出现过
 * 「按 12-04 查询却显示 12-03 的流水」，根因就是筛选按 +08:00、显示却按 UTC。
 * 现在流水、现金台账、发放批次三处共用这里，口径只维护一份。
 */

export const dayMs = 24 * 60 * 60 * 1000;

/** 北京时间 offsetDays 天前的日期串（YYYY-MM-DD）。 */
export function beijingDate(offsetDays = 0, now = Date.now()) {
  return new Date(now + 8 * 60 * 60 * 1000 - offsetDays * dayMs).toISOString().slice(0, 10);
}

/** YYYY-MM-DD 当天 00:00（北京时间）的时间戳；非法日期返回 null。 */
export function beijingDayStart(date) {
  const value = Date.parse(`${date}T00:00:00+08:00`);
  return Number.isFinite(value) ? value : null;
}

/**
 * 把「from/to 或 days」解析成区间。
 *   - from / to 都给了（或只给一端）→ 按闭区间，缺的一端开放；
 *   - 都没给 → 按 days 取最近 N 天，days = 0 表示不限时间（看全量）。
 * 返回的 lower / upper 是毫秒时间戳，可直接和 Date.parse 的结果比。
 */
export function resolveRange({ from = '', to = '', days = 3 } = {}) {
  const hasRange = Boolean(from || to);
  const span = Number.isFinite(Number(days)) ? Math.max(0, Number(days)) : 3;
  const range = hasRange
    ? { from: String(from || ''), to: String(to || beijingDate(0)), mode: 'range' }
    : span > 0
      ? { from: beijingDate(span - 1), to: beijingDate(0), mode: 'days' }
      : { from: '', to: '', mode: 'all' };
  const fromMs = range.from ? beijingDayStart(range.from) : null;
  const toMs = range.to ? beijingDayStart(range.to) : null;
  return {
    range,
    span,
    lower: fromMs === null ? -Infinity : fromMs,
    upper: toMs === null ? Infinity : toMs + dayMs - 1,
    label: range.mode === 'days'
      ? `近${span}天 · ${range.from.slice(5)} 至 ${range.to.slice(5)}`
      : range.mode === 'all'
        ? '全部时间'
        : `${range.from || '最早'} 至 ${range.to || '今天'}`
  };
}

/** 时间戳缺失时返回 0（调用方据此判断「无时间」的分录要不要保留）。 */
export function timeOf(value) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? time : 0;
}
