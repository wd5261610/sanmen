import { createHash } from 'node:crypto';
import { fail } from './domain.mjs';
import { accounts } from './platform-accounts.mjs';
import { ensureUniqueMemberNumbers, nextMemberNumber } from './member-numbers.mjs';
import { createMemberInvitations, inviteCodePattern } from './member-invitations.mjs';
import { createWechatQr } from './wechat-qr.mjs';
import { issueInviteGift, inviteGiftReadiness, inviteGiftRule, inviteGiftUnits, inviteGiftBlocked, inviteGiftEmptyCode, inviteGiftEmptyMessage, inviteGiftLockedMessage, assertInviteGiftAvailable, unitsToYuan, inviteGiftCurrency } from './invite-gift.mjs';
import { memberGateView } from './member-gate.mjs';
import { guestPurchaseAllowed } from './consumer-access.mjs';
import { autoActivateNewMember } from './member-activation.mjs';
import { ensureRootMember, rootMemberId } from './root-account.mjs';

export const loginNoticeVersion = '2026-10-27-v2';

// This table is deliberately outside generic entities/admin exports.
export function createWechatAuth(store, options = {}, fetcher = fetch) {
  const mode = options.mode || 'local-demo';
  if (!['wechat', 'local-demo'].includes(mode)) throw new Error('FHBOSS_AUTH_MODE must be wechat or local-demo');
  const appId = options.appId || '', secret = options.secret || '';
  const configured = /^wx[a-f0-9]{16}$/.test(appId) && /^[a-f0-9]{32}$/i.test(secret);
  if (mode === 'wechat') ensureUniqueMemberNumbers(store);
  store.db.exec(`CREATE TABLE IF NOT EXISTS wechat_identities (
    app_id TEXT NOT NULL, open_id TEXT NOT NULL, member_id TEXT NOT NULL, created TEXT NOT NULL,
    PRIMARY KEY(app_id, open_id), UNIQUE(app_id, member_id));
    CREATE TABLE IF NOT EXISTS wechat_login_consents (
      app_id TEXT NOT NULL, member_id TEXT NOT NULL, notice_version TEXT NOT NULL,
      accepted_at TEXT NOT NULL, PRIMARY KEY(app_id,member_id,notice_version));`);
  const attempts = new Map(), codes = new Map();
  const invitations = mode === 'wechat' ? createMemberInvitations(store, { appId, ownsIdentity }) : null;
  const qr = createWechatQr({ appId, secret, environment: options.qrCodeEnv || 'release', cacheDir: options.invitationCacheDir, fetcher });
  function status() { return { mode, configured: mode === 'local-demo' || configured, ...(mode === 'wechat' ? { appId, loginNoticeVersion, invitationEnabled: configured, invitationRule: 'first-registration-only', qrEnvironment: qr.environment } : {}) }; }
  function ownsIdentity(memberId) { return configured && Boolean(store.db.prepare('SELECT 1 FROM wechat_identities WHERE app_id=? AND member_id=?').get(appId, memberId)); }
  function limit(ip, now) {
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
    const attempt = attempts.get(ip) || { count: 0, until: now + 60000 };
    if (attempt.count >= 20 || (!attempts.has(ip) && attempts.size >= 2000)) fail('登录尝试过多，请一分钟后重试', 429);
    attempt.count++; attempts.set(ip, attempt);
  }
  async function login(input, ip) {
    if (mode !== 'wechat' || !configured) fail('微信登录尚未配置，请先在本机服务端配置测试号 AppSecret', 503);
    limit(ip, Date.now());
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.code !== 'string' || !/^[a-zA-Z0-9_-]{8,256}$/.test(input.code)) fail('微信登录凭证格式不正确');
    if (input.appId !== appId) fail('小程序 AppID 与服务端配置不一致', 409);
    if (input.accepted !== true || input.noticeVersion !== loginNoticeVersion) fail('请阅读登录说明并勾选同意后，再使用新版微信登录', 400);
    if (input.inviteCode !== undefined && (typeof input.inviteCode !== 'string' || !inviteCodePattern.test(input.inviteCode))) fail('邀请标识格式不正确');
    const now = Date.now(), digest = createHash('sha256').update(input.code).digest('hex');
    for (const [key, until] of codes) if (until <= now) codes.delete(key);
    if (codes.has(digest)) fail('登录凭证已使用，请重新发起微信登录', 409);
    if (codes.size >= 5000) fail('登录服务繁忙，请稍后重试', 429);
    codes.set(digest, now + 10 * 60000);
    const endpoint = new URL('https://api.weixin.qq.com/sns/jscode2session');
    endpoint.search = new URLSearchParams({ appid: appId, secret, js_code: input.code, grant_type: 'authorization_code' }).toString();
    let result;
    try {
      const response = await fetcher(endpoint, { signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (!response.ok) fail('微信登录服务暂时不可用，请稍后重试', 502);
      result = await response.json();
    } catch { fail('微信登录服务暂时不可用，请稍后重试', 502); }
    // Never propagate upstream messages, request URL, session_key or unionid.
    if (result?.errcode) {
      if ([40029, 40163, 40226].includes(Number(result.errcode))) fail('微信登录凭证无效或已过期，请重新登录', 401);
      if ([40013, 40125, 40164].includes(Number(result.errcode))) fail('微信应用配置校验失败，请检查服务端配置', 503);
      fail('微信登录服务暂时不可用，请稍后重试', 502);
    }
    if (typeof result?.openid !== 'string' || !/^[a-zA-Z0-9_-]{10,128}$/.test(result.openid) || typeof result.session_key !== 'string' || !result.session_key) fail('微信登录服务返回异常，请稍后重试', 502);
    const openId = result.openid;
    result = null; // Identity login does not need to store the session key.
    return store.transaction(() => {
      const identity = store.db.prepare('SELECT member_id FROM wechat_identities WHERE app_id=? AND open_id=?').get(appId, openId);
      let member = identity && store.get('members', identity.member_id);
      let invitation = input.inviteCode ? { status: 'existing-member' } : null;
      // 停用（status 非 normal）继续拒绝：停用是惩罚手段，不能靠重新登录绕过去。
      if (identity && member && member.status !== 'normal') fail('此会员已停用，请联系平台', 403);
      // 会员被软删（进回收站）＝账号已注销：释放这条微信绑定，按新会员重新注册。
      // 否则这个微信会被永久锁死在「此会员已停用」上 —— 清理测试账号、注销账号之后，
      // 本人再怎么打开小程序都进不来（2026-11-29 线上就踩过：清理 23 位会员后集体 403）。
      const released = Boolean(identity) && !member;
      if (released) store.db.prepare('DELETE FROM wechat_identities WHERE app_id=? AND open_id=?').run(appId, openId);
      if (!identity || released) {
        const selected = input.inviteCode ? invitations.resolve(input.inviteCode) : null;
        // 2026-12-04：邀请人自己付不出这 200，就不许把新人拉进来。
        // 这里在**创建会员之前**拦，抛错让整个事务回滚 —— 会员、微信身份、推荐关系一并不落库，
        // 扫码的人看到「邀请人抵扣券已用完」，老会员补了券再用同一个码就能正常拉新。
        if (selected) assertInviteGiftAvailable(store, selected.inviter.id);
        const memberId = store.id('wx-member-');
        // 2026-11-29 起：没走邀请码的人是「未激活会员」，能浏览不能下单。
        // 不给他编造一个上级，等他自己扫老会员的码再用 bindInvitation 补绑 —— 补绑成功才变 active。
        // 例外：平台把「会员准入」临时切成注册即激活（提审期间，让审核员能走完下单），
        // 此时没带邀请码注册也直接给 active；开关过期自动失效，见 member-activation.mjs。
        const autoActive = autoActivateNewMember(store);
        member = store.put('members', memberId, {
          name: '微信会员', memberId: nextMemberNumber(store),
          tenantId: 'local-platform', level: '普通会员', status: 'normal', phone: '',
          avatar: '', bio: '', gender: '保密', birthday: '',
          inviterId: selected?.inviter.id || '',
          consumerStatus: selected || autoActive ? 'active' : 'pending',
          ...Object.fromEntries(Object.values(accounts).map(([field]) => [field, 0])),
          source: 'wechat', sourceLabel: selected ? '微信登录注册（邀请）' : autoActive ? '微信登录注册（准入放开期自动激活）' : '微信登录注册（未绑定推荐人）'
        });
        store.db.prepare('INSERT INTO wechat_identities VALUES(?,?,?,?)').run(appId, openId, memberId, new Date().toISOString());
        if (selected) {
          invitations.recordBinding(member.id, selected);
          // 邀请人出资的赠券：绑定成功后在同一事务内发放。
          // 发券失败只记原因，绝不阻断注册 —— 新会员不能因为邀请人券不够就注册不了。
          const reward = issueInviteGift(store, {
            inviteeId: member.id, inviterId: selected.inviter.id, code: selected.code,
            actor: { role: 'system', subject: 'invite-gift' }
          });
          invitation = {
            status: 'bound',
            inviterName: selected.inviter.name || '微信会员',
            reward: reward.status === 'issued'
              ? { status: 'issued', amountYuan: reward.amountYuan, currency: reward.currency, fundedBy: reward.fundedBy }
              : { status: reward.status || 'skipped', reason: reward.reason || '' }
          };
        }
      } else if (input.inviteCode) {
        // 扫码前就已经登录过的人（先点了微信登录、之后才扫老会员的码）：
        // 这里补绑并激活，扫完即成为正式会员，不必重新注册。
        // 「一生只能绑一次」的校验全在 bindLater 内（不能换人、不能绑自己、不能成环）。
        // 已经是正式会员时把原因回给前端提示，绝不因此阻断登录。
        try {
          // 券不够时 bindLater 会直接抛 409（校验在其内部、结构校验之后），这里不重复判断。
          const { inviter } = invitations.bindLater(member.id, input.inviteCode);
          const gift = issueInviteGift(store, {
            inviteeId: member.id, inviterId: inviter.id, code: input.inviteCode,
            actor: { role: 'member', subject: member.id }
          });
          invitation = {
            status: 'bound', late: true,
            inviterName: String(inviter.name || '微信会员').slice(0, 40),
            reward: gift.status === 'issued'
              ? { status: 'issued', amountYuan: gift.amountYuan, currency: gift.currency, fundedBy: gift.fundedBy }
              : { status: gift.status || 'skipped', reason: gift.reason || '' }
          };
          member = store.get('members', member.id) || member;
        } catch (error) {
          // 扫码的人本来就已经登录了：这里不该把登录一起失败，只把「这次邀请没生效」回给前端。
          const empty = error?.code === inviteGiftEmptyCode;
          invitation = {
            status: empty ? 'gift-unavailable' : 'existing-member',
            reason: String(empty ? inviteGiftEmptyMessage : error?.message || '推荐关系不可变更').slice(0, 120)
          };
        }
      }
      store.db.prepare('INSERT OR IGNORE INTO wechat_login_consents VALUES(?,?,?,?)')
        .run(appId, member.id, loginNoticeVersion, new Date().toISOString());
      const token = store.session('member', member.id);
      store.audit(member.id, released ? '微信身份登录（原账号已删除，重新注册）' : '微信身份登录', member.id);
      return { token, expiresAt: Date.now() + 12 * 3600 * 1000, profile: { id: member.id, name: member.name, memberId: member.memberId }, mode: 'wechat', gate: memberGateView(member, guestPurchaseAllowed(store)), ...(invitation ? { invitation } : {}) };
    });
  }
  /**
   * 邀请赠券口径（2026-11-29 v4 起分层出资）。
   * 前端只需要知道「每邀请一位新会员送多少」，不再让会员填金额。
   */
  function rewardNotice() {
    const rule = inviteGiftRule(store);
    const units = inviteGiftUnits(store);
    return {
      enabled: units > 0, fundedBy: 'tiered', currency: inviteGiftCurrency,
      giftYuan: unitsToYuan(units), maxYuan: rule.maxYuan,
      perInvite: true, permanent: true,
      tierRule: '第一级会员（总账号直接邀请）的赠券由总账号出资；第二级及以下由邀请人本人抵扣券出资，本人券不足 200 时无法邀请新人'
    };
  }
  /**
   * 某个会员的邀请码对应赠券状态。
   *
   * 2026-11-29 v4 起分层：总账号的码（第一级）由总账号无限额出资，永远发得出来；
   * 普通会员的码要看本人可用抵扣券够不够。
   * **2026-12-04 起口径变了**：不够不再是「先不发、关系照常」，而是拉新直接失败，
   * 所以这里额外回 giftBlocked，前端要在扫码预览页就提示，别让人白走一遍授权登录。
   * 仍只回布尔值，绝不把邀请人的余额数字吐给扫码者。
   */
  function giftState(memberId, viewer = 'self') {
    const state = inviteGiftReadiness(store, memberId);
    const blocked = inviteGiftBlocked(store, memberId);
    const reason = blocked ? (state.reason || 'insufficient') : '';
    // 对外（扫码新人）只说「邀请人抵扣券已用完」，不向陌生人解释账户构成；
    // 对本人要说清楚是「赠券只能消费」，否则他会以为自己券丢了。
    const selfMessage = reason === 'gift-locked' ? inviteGiftLockedMessage : inviteGiftEmptyMessage;
    return {
      giftAmountYuan: unitsToYuan(state.units),
      giftReady: state.ready,
      giftBlocked: blocked,
      giftBlockReason: reason,
      giftBlockedMessage: blocked ? (viewer === 'public' ? inviteGiftEmptyMessage : selfMessage) : '',
      giftPerInvite: true, giftPermanent: true,
      fundedBy: state.fundedBy, fundedByLabel: state.fundedByLabel
    };
  }
  /**
   * 个人中心用的邀请视图。
   *
   * 2026-11-29 修：pending（未激活）会员打开「我的」时，profile 会连带取邀请信息，
   * 旧实现直接 403 —— 前端拿不到 profile，整页退化成「暂未连接」、余额全是「—」。
   * 能不能邀请是**一项能力**，不是**能不能看自己资料**的前提，所以这里改为：
   * 资格不够就回 gate 标记 + 空 code，页面照常展示；真正出海报（invitationQr）仍严格校验。
   */
  function invitationFor(memberId, options = {}) {
    if (!configured || !invitations) fail('当前环境未开通真实微信邀请', 503);
    const member = store.get('members', memberId);
    const gate = memberGateView(member, guestPurchaseAllowed(store));
    const state = inviteGiftReadiness(store, memberId);
    let own;
    try { own = invitations.own(memberId); }
    catch (error) {
      // 只有个人中心（profile 内嵌）走宽容分支；「取我的邀请码」「出海报」仍然保持 403。
      if (error.status !== 403 || !options.lenient) throw error;
      return {
        code: '', name: String(member?.name || ''), memberNumberTail: String(member?.memberId || '').slice(-4),
        path: '', rule: 'bind-once', canInvite: false, gate,
        ...giftState(memberId), environment: qr.environment, newMemberReward: rewardNotice()
      };
    }
    return {
      ...own, ...giftState(memberId), canInvite: true, gate,
      // 只有本人看自己的码时才回可用券数字，扫码者（publicInvitation）永远看不到别人的余额
      giftAvailableYuan: state.payer === 'platform-root' ? undefined : unitsToYuan(state.availableUnits),
      environment: qr.environment, newMemberReward: rewardNotice()
    };
  }
  function publicInvitation(code) {
    if (!configured || !invitations) fail('当前环境未开通真实微信邀请', 503);
    const own = invitations.publicInfo(code);
    // publicInfo 只回脱敏视图（不带邀请人 ID），出资方判定要拿邀请人本人来算
    const resolved = invitations.resolve(code);
    return { ...own, ...giftState(resolved.inviter.id, 'public'), environment: qr.environment, newMemberReward: rewardNotice() };
  }
  async function invitationQr(memberId) {
    const own = invitationFor(memberId);
    // 邀请视图对未激活会员是宽容的（个人中心不能打不开），但「真的出码」必须拦住：
    // 让 pending 会员拉人会把新人挂在一条到不了总账号的断链上。
    if (!own.code) fail('会员身份待完善：完成会员登记后才能邀请他人', 403);
    // 2026-12-04：券不够就不出码 —— 扫进来的人注册会被直接拒绝，生成海报等于让人白跑一趟。
    if (own.giftBlocked) fail(inviteGiftEmptyMessage, 409);
    return { ...own, image: await qr.getQr(own.code) };
  }
  /**
   * 总账号「渔洲易选」的官方邀请码。
   *
   * 为什么需要它：平台只允许会员消费，而会员必须是「被老会员推荐进来」的；
   * 总账号是第一个会员，没有人能邀请它，所以它的码就是平台唯一的对外入口。
   * 没有这个码，新用户永远停在「未激活」，规则会把自己锁死。
   */
  async function rootInvitation() {
    if (!configured || !invitations) fail('当前环境未开通真实微信邀请', 503);
    ensureRootMember(store);
    const own = invitations.own(rootMemberId);
    return { ...own, ...giftState(rootMemberId), environment: qr.environment, image: await qr.getQr(own.code), newMemberReward: rewardNotice() };
  }
  /**
   * 存量会员补绑推荐人：自己注册的会员事后扫老会员的码，成为对方的直推人。
   * 与首次注册同一套规则——一生一次、不可更换、不可绑自己、不可成环；
   * 绑成功后按同一规则发新人券（同一事务，避免"绑上了但没发"）。
   */
  function bindInvitation(memberId, input) {
    if (!configured || !invitations) fail('当前环境未开通真实微信邀请', 503);
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('补绑参数不正确', 400);
    const code = typeof input.code === 'string' ? input.code.trim() : '';
    if (!inviteCodePattern.test(code)) fail('邀请标识格式不正确', 400);
    return store.transaction(() => {
      // 券不够时 bindLater 内部直接抛 409（结构校验之后才查券），与首次注册同一口径。
      const { inviter } = invitations.bindLater(memberId, code);
      const reward = issueInviteGift(store, {
        inviteeId: memberId, inviterId: inviter.id, code,
        actor: { role: 'member', subject: memberId }
      });
      return {
        status: 'bound',
        inviterName: String(inviter.name || '微信会员').slice(0, 40),
        reward: reward.status === 'issued'
          ? { status: 'issued', amountYuan: reward.amountYuan, currency: reward.currency, fundedBy: reward.fundedBy }
          : { status: reward.status || 'skipped', reason: reward.reason || '' }
      };
    });
  }
  /**
   * 兼容旧版小程序：v1 里这里用来「设置本人邀请码的赠券额度」。
   * v2 起金额固定、不需要设置，接口保留为幂等空操作，直接返回当前邀请状态，
   * 免得没升级的客户端点到报错（也绝不再产生预冻结）。
   */
  function setGift(memberId) {
    if (!configured || !invitations) fail('当前环境未开通真实微信邀请', 503);
    return invitationFor(memberId);
  }
  function invitationRelation(memberId) { if (!invitations) return { bound: false, inviterName: '' }; return invitations.relation(memberId); }
  return { mode, status, login, ownsIdentity, invitationFor, publicInvitation, invitationQr, rootInvitation, bindInvitation, invitationRelation, setGift };
}

export function wechatConfigFromEnv() {
  return { mode: process.env.FHBOSS_AUTH_MODE || 'local-demo', appId: process.env.FHBOSS_WECHAT_APPID || '', secret: process.env.FHBOSS_WECHAT_APPSECRET || '', qrCodeEnv: process.env.FHBOSS_QRCODE_ENV || 'release' };
}
