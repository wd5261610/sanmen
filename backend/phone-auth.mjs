/**
 * 手机号验证码登录 / 绑定手机号。
 *
 * 设计要点：
 * 1. 手机号是两端（小程序 / H5）的**共同身份锚点**：小程序登录后强制绑定手机号，
 *    H5 用同一手机号收验证码登录，落到的就是同一条 member 记录，天然打通账号。
 * 2. 验证码只存哈希（sha256(phone:code)），不落明文；5 分钟过期、5 次错误即作废。
 * 3. 限流：同一手机号 60 秒一次、每天 10 次，避免短信轰炸与费用失控。
 * 4. 绑定冲突时，若当前微信账号是「空账号」（无订单、无券、无推荐人），
 *    自动把微信身份迁到手机号对应的老会员上并删除空账号 —— 这就是两端的账号合并。
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { fail } from './domain.mjs';
import { nextMemberNumber } from './member-numbers.mjs';
import { accounts } from './platform-accounts.mjs';
import { memberGateView } from './member-gate.mjs';
import { guestPurchaseAllowed } from './consumer-access.mjs';
import { sendVerificationSms, smsMode, smsConfig } from './sms.mjs';

const PHONE_PATTERN = /^1[3-9]\d{9}$/;
const TTL_MINUTES = 5;
const RESEND_SECONDS = 60;
const DAILY_LIMIT = 10;
const MAX_ATTEMPTS = 5;

const codeDigest = (phone, code) => createHash('sha256').update(phone + ':' + code).digest('hex');
const beijingDay = now => new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);

export function createPhoneAuth(store, options = {}) {
  const appId = options.appId || '';

  store.db.exec(`CREATE TABLE IF NOT EXISTS phone_login_codes(
    phone TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL,
    day TEXT NOT NULL,
    day_count INTEGER NOT NULL DEFAULT 1);`);

  // 手机号唯一：小程序绑定与 H5 注册并发时，靠数据库兜底，防止同一号码落到两个会员。
  // 只约束「未删除」的会员，账号注销（软删）后号码可以重新绑定。
  // 用 try/catch 包住：万一历史数据已有重复，启动只告警不阻断，业务仍按应用层校验运行。
  try {
    store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS members_phone_unique
      ON entities(trim(json_extract(data,'$.phone')))
      WHERE kind='members' AND deleted=0
        AND json_type(data,'$.phone')='text'
        AND length(trim(json_extract(data,'$.phone')))>0;`);
  } catch (error) {
    console.warn('[phone-auth] 手机号唯一索引创建失败（可能存在历史重复手机号）：' + error.message);
  }

  function findMemberByPhone(phone) {
    const row = store.db.prepare(`SELECT id FROM entities
      WHERE kind='members' AND deleted=0
        AND json_type(data,'$.phone')='text'
        AND trim(json_extract(data,'$.phone'))=?
      LIMIT 1`).get(phone);
    return row ? store.get('members', row.id) : null;
  }

  function normalisePhone(input) {
    const value = String(input || '').replace(/\D/g, '');
    if (!PHONE_PATTERN.test(value)) fail('请输入正确的手机号');
    return value;
  }

  /** 是否为可被合并的「空账号」：没有任何业务沉淀，迁走不会丢数据 */
  function isMergeableMember(member) {
    if (!member) return false;
    if (store.orders(member.id).length) return false;
    if (String(member.inviterId || '').trim()) return false;
    // 任一账户有余额就不能合并，否则等于把券凭空转移
    const balances = Object.values(accounts).map(([field]) => Number(member[field] || 0));
    return balances.every(value => !value);
  }

  function mergeIntoWechatIdentity(fromId, toId) {
    if (!appId) return false;
    const moved = store.db.prepare('UPDATE wechat_identities SET member_id=? WHERE app_id=? AND member_id=?')
      .run(toId, appId, fromId);
    if (!moved.changes) return false;
    store.remove('members', fromId);
    store.audit(toId, '账号合并（微信空账号并入手机号会员）', fromId);
    return true;
  }

  async function sendCode(rawPhone) {
    const phone = normalisePhone(rawPhone);
    const now = Date.now();
    const today = beijingDay(now);
    const row = store.db.prepare('SELECT * FROM phone_login_codes WHERE phone=?').get(phone);

    if (row && now - row.sent_at < RESEND_SECONDS * 1000) {
      const wait = Math.ceil((RESEND_SECONDS * 1000 - (now - row.sent_at)) / 1000);
      fail(`请 ${wait} 秒后再获取验证码`, 429);
    }
    const dayCount = row && row.day === today ? row.day_count : 0;
    if (dayCount >= DAILY_LIMIT) fail('今天获取验证码次数过多，请明天再试', 429);

    // 固定验证码只在**显式打开联调开关**时生效（FHBOSS_SMS_DEV_ALLOW=1）。
    // 2026-12-06 事故：生产 .env 里留了 FHBOSS_SMS_DEV_CODE=123456，而 /api/member/phone/bind-code
    // 对外可达 —— 任何人用固定码就能把别人的手机号绑到自己账号上（进而合并接管），等于账号劫持。
    // 因此改成双开关：既要有固定码，又要有显式许可；且接入真实短信后一律走随机码。
    const fixed = String(process.env.FHBOSS_SMS_DEV_CODE || '').trim();
    const allowFixed = String(process.env.FHBOSS_SMS_DEV_ALLOW || '').trim() === '1';
    const code = !smsConfig().enabled && allowFixed && /^\d{6}$/.test(fixed)
      ? fixed
      : String(randomInt(0, 1000000)).padStart(6, '0');
    const expires = now + TTL_MINUTES * 60 * 1000;

    store.db.prepare(`INSERT INTO phone_login_codes(phone,code_hash,expires,attempts,sent_at,day,day_count)
      VALUES(?,?,?,0,?,?,?)
      ON CONFLICT(phone) DO UPDATE SET code_hash=excluded.code_hash, expires=excluded.expires,
        attempts=0, sent_at=excluded.sent_at, day=excluded.day, day_count=excluded.day_count`)
      .run(phone, codeDigest(phone, code), expires, now, today, dayCount + 1);

    const sent = await sendVerificationSms(phone, code, TTL_MINUTES);
    return {
      phone: phone.slice(0, 3) + '****' + phone.slice(-4),
      expiresIn: TTL_MINUTES * 60,
      dev: Boolean(sent.dev),
      mode: sent.mode
    };
  }

  /** 校验并消费验证码；失败即抛错，成功后删除该手机号的验证码 */
  function verifyCode(phone, rawCode) {
    const code = String(rawCode || '').trim();
    if (!/^\d{6}$/.test(code)) fail('请输入 6 位验证码');

    const row = store.db.prepare('SELECT * FROM phone_login_codes WHERE phone=?').get(phone);
    if (!row) fail('请先获取验证码', 400);
    if (row.expires <= Date.now()) {
      store.db.prepare('DELETE FROM phone_login_codes WHERE phone=?').run(phone);
      fail('验证码已过期，请重新获取', 400);
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      store.db.prepare('DELETE FROM phone_login_codes WHERE phone=?').run(phone);
      fail('验证码错误次数过多，请重新获取', 429);
    }

    const expected = Buffer.from(row.code_hash, 'hex');
    const actual = Buffer.from(codeDigest(phone, code), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      store.db.prepare('UPDATE phone_login_codes SET attempts=attempts+1 WHERE phone=?').run(phone);
      fail('验证码不正确', 401);
    }
    store.db.prepare('DELETE FROM phone_login_codes WHERE phone=?').run(phone);
  }

  function login(rawPhone, rawCode) {
    const phone = normalisePhone(rawPhone);
    verifyCode(phone, rawCode);

    return store.transaction(() => {
      let member = findMemberByPhone(phone);
      let isNew = false;
      if (!member) {
        const memberId = store.id('ph-member-');
        try {
          member = store.put('members', memberId, {
            name: '手机会员', memberId: nextMemberNumber(store),
            tenantId: 'local-platform', level: '普通会员', status: 'normal',
            phone, phoneVerifiedAt: new Date().toISOString(),
            avatar: '', bio: '', gender: '保密', birthday: '', inviterId: '',
            // 与「没走邀请码的微信新会员」保持一致：能浏览，激活后才能下单
            consumerStatus: 'pending',
            ...Object.fromEntries(Object.values(accounts).map(([field]) => [field, 0])),
            source: 'phone', sourceLabel: '手机号验证码登录注册'
          });
        } catch (error) {
          // 两个请求同时注册同一号码：唯一索引会让后者失败，转为「请重新登录」可自愈
          if (/UNIQUE|constraint/i.test(String(error?.message || ''))) fail('该手机号正在被其他请求注册，请重试', 409);
          throw error;
        }
        isNew = true;
      } else if (member.status !== 'normal') {
        fail('此会员已停用，请联系平台', 403);
      }

      const token = store.session('member', member.id);
      store.audit(member.id, isNew ? '手机号验证码注册登录' : '手机号验证码登录', member.id);
      return {
        token,
        expiresAt: Date.now() + 12 * 3600 * 1000,
        profile: { id: member.id, name: member.name, memberId: member.memberId, phone: member.phone },
        mode: 'phone', isNew,
        gate: memberGateView(member, guestPurchaseAllowed(store))
      };
    });
  }

  /**
   * 把手机号绑到当前登录的会员上。
   * 返回 merged=true 时，前端必须用返回的新 token 覆盖本地（因为是另一个会员账号）。
   */
  function bindPhone(memberId, rawPhone) {
    const phone = normalisePhone(rawPhone);
    const member = store.get('members', memberId);
    if (!member || member.status !== 'normal') fail('会员不可用', 403);

    const holder = findMemberByPhone(phone);
    if (holder && holder.id === memberId) return { phone, changed: false, merged: false };

    if (holder) {
      // 手机号已属于另一个会员：只有当前账号是空账号才允许合并
      if (!isMergeableMember(member)) {
        fail('该手机号已绑定其他会员，且当前账号已有业务记录，请联系客服合并', 409);
      }
      return store.transaction(() => {
        const linked = mergeIntoWechatIdentity(memberId, holder.id);
        if (!linked) {
          // 不是微信来源（例如已合并过一次），退化为直接绑定会冲突，直接拒绝
          fail('该手机号已绑定其他会员，请联系客服处理', 409);
        }
        const token = store.session('member', holder.id);
        const row = store.get('members', holder.id);
        return {
          phone, changed: true, merged: true, token,
          profile: { id: row.id, name: row.name, memberId: row.memberId, phone: row.phone }
        };
      });
    }

    try {
      store.put('members', memberId, { ...member, phone, phoneVerifiedAt: new Date().toISOString() });
    } catch (error) {
      // 唯一索引兜底：并发绑定同一号码时，后到的一方转成可读的 409，而不是 500
      if (/UNIQUE|constraint/i.test(String(error?.message || ''))) fail('该手机号已绑定其他会员，请刷新后重试', 409);
      throw error;
    }
    store.audit(memberId, '绑定手机号', memberId);
    return { phone, changed: true, merged: false };
  }

  /** 小程序没有微信手机号授权权限（如个人主体）时的兜底：手机号 + 短信验证码绑定 */
  function bindPhoneWithCode(memberId, rawPhone, rawCode) {
    const phone = normalisePhone(rawPhone);
    verifyCode(phone, rawCode);
    return bindPhone(memberId, phone);
  }

  function status() {
    return { smsMode: smsMode(), devCodeConfigured: Boolean(String(process.env.FHBOSS_SMS_DEV_CODE || '').trim()) };
  }

  return { sendCode, login, bindPhone, bindPhoneWithCode, findMemberByPhone, status };
}
