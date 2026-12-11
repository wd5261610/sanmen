// 消费准入开关：决定「未激活会员能不能下单」。
//
// 与 memberActivation 的分工（两者不要混）：
//   memberActivation  → 注册那一刻给什么初始状态（invite-only 新建即 pending / open 注册即 active）
//   consumerAccess    → 已经是 pending 的人，能不能直接下单
//
// 历史背景：2026-11-29 定稿「只有会员能消费」，pending 只能浏览。2026-12-07 用户要求
// 关掉这道闸，让所有登录用户都能下单 —— 邀请关系从此只用于计酬（直推券、推荐奖），
// 不再充当准入门槛。
//
// 为什么单独做一个模块而不是塞进 memberActivation：
//   准入是「临时放行」，带 expiresAt 安全阀；消费权限是「经营口径」，不该自动过期。
//   两者混在一起会让「放行了，但过期后老会员又买不了」这种事发生。
//
// 默认值仍是 members-only：库里没有这条设置时按严格口径走，不会因为漏建配置就悄悄放开。

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export const consumerAccessModes = {
  membersOnly: 'members-only',
  open: 'open'
};

export const consumerAccessLabels = {
  [consumerAccessModes.membersOnly]: '仅激活会员可下单（正式经营口径）',
  [consumerAccessModes.open]: '所有登录用户可下单（不校验会员身份）'
};

const defaultSetting = { mode: consumerAccessModes.membersOnly, revision: 0, updatedBy: '', updatedAt: '', memo: '', expiresAt: '' };

export function consumerAccessSetting(store) {
  const row = store.setting('consumerAccess');
  const merged = { ...defaultSetting, ...(row || {}) };
  if (!consumerAccessLabels[merged.mode]) merged.mode = defaultSetting.mode;
  return merged;
}

/**
 * 未激活会员（consumerStatus=pending）是否可以下单。
 *
 * expiresAt 是提审场景的安全阀：放开是为了让审核员走完下单流程，忘了关就等于
 * 把「仅受邀会员可下单」这条硬规定废掉。设了截止时间就自动收回，不用靠人记。
 * 不设 expiresAt 表示长期放开（目前没有这种用法，留作运营应急口子）。
 */
export function guestPurchaseAllowed(store, now = Date.now()) {
  const row = consumerAccessSetting(store);
  if (row.mode !== consumerAccessModes.open) return false;
  if (!row.expiresAt) return true;
  const until = Date.parse(row.expiresAt);
  return Number.isFinite(until) && now < until;
}

export function consumerAccessView(store, now = Date.now()) {
  const row = consumerAccessSetting(store);
  const until = row.expiresAt ? Date.parse(row.expiresAt) : NaN;
  const effective = guestPurchaseAllowed(store, now);
  return {
    ...row,
    labels: consumerAccessLabels,
    guestPurchaseAllowed: effective,
    expired: row.mode === consumerAccessModes.open && !effective,
    remainingHours: Number.isFinite(until) ? Math.max(0, Math.round((until - now) / 3600000)) : null
  };
}

/**
 * 切换开关。沿用平台后台的 revision 乐观锁约定。
 *
 * 切 open 建议带 expiresAt（提审用完自动失效）；不强制，但脚本 review-mode 会自动给 7 天。
 * 切回 members-only 会清掉 expiresAt，避免下次误读成"过期但仍是 open"。
 * 收回不追缴已经下过的单，只影响之后的下单请求。
 */
export function saveConsumerAccess(store, input, actor) {
  if (actor?.role !== 'admin') fail('请登录平台后台', 401);
  const old = consumerAccessSetting(store);
  if (input.revision !== old.revision) fail('消费准入设置已更新，请刷新重试', 409);
  const mode = input.mode;
  if (!consumerAccessLabels[mode]) fail('消费准入模式不正确');
  let expiresAt = '';
  if (mode === consumerAccessModes.open && String(input.expiresAt || '').trim()) {
    const until = Date.parse(String(input.expiresAt).trim());
    if (!Number.isFinite(until)) fail('失效时间格式不正确');
    if (until <= Date.now()) fail('失效时间必须晚于当前时间');
    if (until > Date.now() + 90 * 86400000) fail('失效时间不得超过 90 天');
    expiresAt = new Date(until).toISOString();
  }
  return store.transaction(() => {
    const row = {
      ...old,
      mode,
      expiresAt,
      memo: String(input.memo ?? old.memo ?? '').slice(0, 200),
      revision: old.revision + 1,
      updatedBy: actor.subject,
      updatedAt: new Date().toISOString()
    };
    store.setting('consumerAccess', row);
    store.audit(actor.subject, '设置消费准入：' + consumerAccessLabels[mode] + (expiresAt ? '（至 ' + expiresAt.slice(0, 10) + '）' : ''), JSON.stringify(row));
    return consumerAccessView(store);
  });
}
