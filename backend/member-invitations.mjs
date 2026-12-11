import { randomBytes } from 'node:crypto';
import { fail } from './domain.mjs';
import { canConsume } from './member-gate.mjs';
import { isRootMember } from './root-account.mjs';
import { assertInviteGiftAvailable } from './invite-gift.mjs';

export const inviteCodePattern = /^[a-f0-9]{24}$/i;

export function createMemberInvitations(store, { appId, ownsIdentity, makeCode = () => randomBytes(12).toString('hex') }) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS wechat_invitation_codes (
    code TEXT PRIMARY KEY, app_id TEXT NOT NULL, inviter_id TEXT NOT NULL, created_at TEXT NOT NULL,
    gift_units INTEGER NOT NULL DEFAULT 0, gift_updated_at TEXT,
    UNIQUE(app_id,inviter_id));
    CREATE TABLE IF NOT EXISTS wechat_invitation_bindings (
      app_id TEXT NOT NULL, invitee_id TEXT NOT NULL, inviter_id TEXT NOT NULL,
      invite_code TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(app_id,invitee_id));`);
  // 存量库补列：建表语句不会给已经存在的表加列
  for (const column of ['gift_units INTEGER NOT NULL DEFAULT 0', 'gift_updated_at TEXT']) {
    try { store.db.exec('ALTER TABLE wechat_invitation_codes ADD COLUMN ' + column); } catch { /* already exists */ }
  }
  /**
   * 谁可以拉人：邀请人本人必须是已激活会员，否则被邀请的人会挂在一条到不了总账号的断链上。
   * 未激活会员（consumerStatus=pending）先补绑，再邀请。
   */
  function eligibleInviter(id) {
    const member = store.get('members', id);
    if (!member || member.status !== 'normal' || member.tenantId !== 'local-platform') fail('邀请已失效或暂不可使用', 404);
    // 总账号「渔洲易选」没有微信身份，它的码是平台官方入口码，不要求有 openid：
    // 否则平台根本没有一个能让第一批人「被推荐进来」的入口，规则自己把自己锁死。
    if (!isRootMember(member) && !ownsIdentity(id)) fail('邀请已失效或暂不可使用', 404);
    if (!canConsume(member)) fail('会员身份待完善：完成会员登记后才能邀请他人', 403);
    return member;
  }
  /** 能被绑定的人：只要账号正常即可（未激活会员正是补绑的主要对象） */
  function eligibleMember(id) {
    const member = store.get('members', id);
    if (!member || member.status !== 'normal' || member.tenantId !== 'local-platform' || !ownsIdentity(id)) fail('邀请已失效或暂不可使用', 404);
    return member;
  }
  /**
   * 邀请码上挂着的历史赠券额度（单位：账户单位）。
   *
   * v2（2026-11-22）起每次邀请送**固定金额**，额度不再写在码上；这两个函数只为
   * 兼容存量数据与旧调用保留，业务发放路径已不再依赖它们（见 invite-gift.mjs）。
   */
  function giftUnitsOf(code) {
    if (typeof code !== 'string' || !inviteCodePattern.test(code)) return 0;
    const row = store.db.prepare('SELECT gift_units FROM wechat_invitation_codes WHERE app_id=? AND code=?').get(appId, code.toLowerCase());
    return Number(row?.gift_units || 0);
  }
  function setGiftUnits(code, units) {
    if (typeof code !== 'string' || !inviteCodePattern.test(code)) fail('邀请标识格式不正确');
    store.db.prepare('UPDATE wechat_invitation_codes SET gift_units=?, gift_updated_at=? WHERE app_id=? AND code=?')
      .run(Number(units) || 0, new Date().toISOString(), appId, code.toLowerCase());
    return Number(units) || 0;
  }
  function view(member, code) {
    return { code, name: String(member.name || '微信会员').slice(0, 40), memberNumberTail: String(member.memberId || '').slice(-4),
      // bind-once：每个会员一生只能建立一次推荐关系，首次注册时绑定，也可以在注册后补绑，绑定后不可更换
      path: '/pages/login/index?invite=' + code + '&returnTo=%2Fpages%2Fhome%2Findex', rule: 'bind-once' };
  }
  function own(memberId) {
    const member = eligibleInviter(memberId);
    return store.transaction(() => {
      let row = store.db.prepare('SELECT code FROM wechat_invitation_codes WHERE app_id=? AND inviter_id=?').get(appId, memberId);
      for (let attempt = 0; !row && attempt < 16; attempt++) {
        const code = makeCode();
        if (typeof code !== 'string' || !inviteCodePattern.test(code)) throw new Error('邀请标识生成异常');
        const normalized = code.toLowerCase();
        if (store.db.prepare('SELECT 1 FROM wechat_invitation_codes WHERE code=?').get(normalized)) continue;
        store.db.prepare('INSERT INTO wechat_invitation_codes (code, app_id, inviter_id, created_at, gift_units, gift_updated_at) VALUES(?,?,?,?,0,\'\')').run(normalized, appId, memberId, new Date().toISOString());
        row = { code: normalized };
      }
      if (!row) fail('暂时无法生成邀请标识，请稍后重试', 503);
      const resolved = resolve(row.code);
      return view(resolved.inviter, row.code);
    });
  }
  function resolve(code) {
    if (typeof code !== 'string' || !inviteCodePattern.test(code)) fail('邀请标识格式不正确');
    const row = store.db.prepare('SELECT inviter_id FROM wechat_invitation_codes WHERE app_id=? AND code=?').get(appId, code.toLowerCase());
    if (!row) fail('邀请已失效或暂不可使用', 404);
    const inviter = eligibleInviter(row.inviter_id);
    const seen = new Set(); let cursor = inviter;
    while (cursor) {
      if (seen.has(cursor.id) || seen.size >= 1000 || cursor.tenantId !== inviter.tenantId) fail('推荐关系异常，请联系平台', 409);
      seen.add(cursor.id);
      if (!cursor.inviterId) break;
      cursor = store.get('members', cursor.inviterId);
      if (!cursor) fail('推荐关系异常，请联系平台', 409);
    }
    return { inviter, code: code.toLowerCase() };
  }
  function publicInfo(code) { const resolved = resolve(code); return view(resolved.inviter, resolved.code); }
  function recordBinding(inviteeId, resolved) {
    const member = store.get('members', inviteeId);
    if (!member || member.id === resolved.inviter.id || member.inviterId !== resolved.inviter.id || member.tenantId !== resolved.inviter.tenantId) fail('推荐绑定校验失败', 409);
    store.db.prepare('INSERT INTO wechat_invitation_bindings VALUES(?,?,?,?,?)').run(appId, member.id, resolved.inviter.id, resolved.code, new Date().toISOString());
    store.audit(member.id, '首次注册绑定推荐人', member.id);
  }
  /**
   * 存量会员补绑推荐人（自己注册、注册时没扫邀请码的人）。
   *
   * 规则与首次注册绑定完全一致：一生只能绑一次、不能绑自己、不能形成关系环。
   * **必须在调用方事务内执行**（补绑与发券要同成败）。
   */
  function bindLater(memberId, code) {
    const member = eligibleMember(memberId);
    const resolved = resolve(code);
    if (member.id === resolved.inviter.id) fail('不能绑定自己的邀请码', 409);
    // bind-once 的产品口径：已经是正式会员（有推荐人）再扫别人的码，只提示不改关系。
    if (member.inviterId) fail('你已经是正式会员，推荐人不可更换', 409);
    if (store.db.prepare('SELECT 1 FROM wechat_invitation_bindings WHERE app_id=? AND invitee_id=?').get(appId, member.id)) fail('你已经是正式会员，推荐关系不可重复绑定', 409);
    // 防环：顺着邀请人的上级链上溯，出现自己就说明会形成 A→B→A 的死循环
    let cursor = resolved.inviter;
    for (let step = 0; cursor && step < 1000; step++) {
      if (cursor.id === member.id) fail('推荐关系会形成循环，无法绑定', 409);
      cursor = cursor.inviterId ? store.get('members', cursor.inviterId) : null;
    }
    // 结构校验都过了，最后才查券：2026-12-04 起邀请人付不出这 200 就不许建立关系。
    // 放在这里而不是调用方，是为了让「不能绑自己 / 已是会员 / 成环」这些更具体的原因优先返回。
    assertInviteGiftAvailable(store, resolved.inviter.id);
    store.put('members', member.id, { ...member, inviterId: resolved.inviter.id, consumerStatus: 'active' }, member.version);
    store.db.prepare('INSERT INTO wechat_invitation_bindings VALUES(?,?,?,?,?)').run(appId, member.id, resolved.inviter.id, resolved.code, new Date().toISOString());
    store.audit(member.id, '存量会员补绑推荐人并激活消费资格', member.id);
    return { inviter: resolved.inviter };
  }
  /** 当前会员的推荐关系（供小程序判断是否需要弹出补绑确认） */
  function relation(memberId) {
    const member = store.get('members', memberId);
    const inviter = member?.inviterId ? store.get('members', member.inviterId) : null;
    return { bound: Boolean(inviter), inviterName: inviter ? String(inviter.name || '微信会员').slice(0, 40) : '' };
  }
  return { own, resolve, publicInfo, recordBinding, bindLater, relation, giftUnitsOf, setGiftUnits };
}
