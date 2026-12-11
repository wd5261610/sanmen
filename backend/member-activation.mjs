// 会员准入开关：决定「没有推荐人的人」注册后是正式会员还是待激活会员。
//
// 背景：2026-11-29 起，没带邀请码注册的人一律 consumerStatus=pending —— 能浏览，
// 不能下单、不能出邀请码，等扫了老会员的码再补绑激活。这样每个会员都挂在一条
// 能追溯到总账号的推荐链上，计酬才有出处。
//
// 但这套口径会让微信审核走不通：审核员用自己的微信登录 → 系统新建一个 pending 会员
// → 点「立即购买」被 403 拦住，而小程序里没有「会员登记」的自助入口。
// 审核只能判定「提示完善身份但无入口 / 无法完成购买」，交易类小程序大概率驳回。
//
// 所以加这个临时开关：提审期间切到 open，新注册即为正式会员，审核员能走完整流程；
// 审核通过后切回 invite-only。开关带 expiresAt 自动失效，避免忘关导致邀请体系被绕过。
//
// 与既有规则的关系：只影响「注册那一刻」的初始状态。带邀请码注册仍然照常绑定、
// 照常发券；已是 pending 的会员仍按补绑路径激活，不受此开关影响。
// 本模块不依赖其它业务模块（自带 fail），供 platform-management / wechat-auth 共用。

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export const memberActivationModes = {
  inviteOnly: 'invite-only',
  open: 'open'
};

export const memberActivationLabels = {
  [memberActivationModes.inviteOnly]: '仅邀请激活（正式经营口径）',
  [memberActivationModes.open]: '注册即激活（审核期临时放开）'
};

const defaultSetting = { mode: memberActivationModes.inviteOnly, revision: 0, expiresAt: '', updatedBy: '', updatedAt: '' };

export function memberActivationSetting(store) {
  const row = store.setting('memberActivation');
  const merged = { ...defaultSetting, ...(row || {}) };
  if (!memberActivationLabels[merged.mode]) merged.mode = defaultSetting.mode;
  return merged;
}

/**
 * 当前是否放开注册即激活。
 *
 * 过期即失效：expiresAt 是安全阀，防止「提审时打开、通过后忘了关」把邀请体系长期绕开。
 * 过期后设置仍是 open（便于看出是谁开的、什么时候开的），但生效值回到 invite-only。
 */
export function autoActivateNewMember(store, now = Date.now()) {
  const row = memberActivationSetting(store);
  if (row.mode !== memberActivationModes.open) return false;
  if (!row.expiresAt) return true;
  const until = Date.parse(row.expiresAt);
  return Number.isFinite(until) && now < until;
}

export function memberActivationView(store, now = Date.now()) {
  const row = memberActivationSetting(store);
  const effective = autoActivateNewMember(store, now);
  const until = row.expiresAt ? Date.parse(row.expiresAt) : NaN;
  return {
    ...row,
    labels: memberActivationLabels,
    effective,
    expired: row.mode === memberActivationModes.open && !effective,
    remainingHours: Number.isFinite(until) ? Math.max(0, Math.round((until - now) / 3600000)) : null
  };
}

/**
 * 切换开关。
 *
 * 只允许平台管理员；revision 必须与当前一致（沿用经营模式开关的乐观锁约定）。
 * open 必须给 expiresAt：没有截止时间的放行等于关掉了邀请制，不允许裸开。
 */
export function saveMemberActivation(store, input, actor) {
  if (actor?.role !== 'admin') fail('请登录平台后台', 401);
  const old = memberActivationSetting(store);
  if (input.revision !== old.revision) fail('会员准入设置已更新，请刷新重试', 409);
  const mode = input.mode;
  if (!memberActivationLabels[mode]) fail('会员准入模式不正确');
  let expiresAt = '';
  if (mode === memberActivationModes.open) {
    const raw = String(input.expiresAt || '').trim();
    const until = Date.parse(raw);
    if (!raw || !Number.isFinite(until)) fail('放开注册即激活必须指定失效时间，避免长期绕过邀请制');
    if (until <= Date.now()) fail('失效时间必须晚于当前时间');
    if (until > Date.now() + 90 * 86400000) fail('失效时间不得超过 90 天');
    expiresAt = new Date(until).toISOString();
  }
  return store.transaction(() => {
    const row = {
      ...old,
      mode,
      expiresAt,
      revision: old.revision + 1,
      updatedBy: actor.subject,
      updatedAt: new Date().toISOString()
    };
    store.setting('memberActivation', row);
    store.audit(actor.subject, '设置会员准入：' + memberActivationLabels[mode] + (expiresAt ? '（至 ' + expiresAt.slice(0, 10) + '）' : ''), JSON.stringify(row));
    return memberActivationView(store);
  });
}
