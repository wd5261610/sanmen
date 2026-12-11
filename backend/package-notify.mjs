/**
 * 旅游券到期提醒的推送通道。
 *
 * 主通道：微信小程序订阅消息（一次性订阅）。会员在小程序里点「开启到期提醒」授权后，
 * 到期前 30 天由每日巡检发出，一次授权只能发一条，所以只在真正需要时消耗。
 *
 * 三种情况自动降级为「站内提醒」而不是硬失败：
 *   ① 没在公众平台建模板（`FHBOSS_SUBSCRIBE_EXPIRE_TPL` 为空）——开发期与上线前都正常；
 *   ② 会员没授权、或该会员没有当前小程序的 openid；
 *   ③ 微信接口报错（额度用完、模板被删）。
 * 提醒记录一样落库，后台能看到「谁没提醒到」，由运营人工补一遍。
 *
 * 模板字段按微信后台建模板时的顺序取值：
 *   thing1  套餐名称
 *   number2 剩余可核次数
 *   time3   到期时间
 * 运营在公众平台建模板时把字段名称设成这三个含义即可，key 由微信自动生成（thing1/number2/time3）。
 */
const API_ORIGIN = 'https://api.weixin.qq.com';
const TIMEOUT_MS = 8000;
const MAX_THING = 20;

let tokenCache = { value: '', expiresAt: 0 };

const config = () => ({
  appId: process.env.FHBOSS_WECHAT_APPID || '',
  secret: process.env.FHBOSS_WECHAT_APPSECRET || '',
  templateId: process.env.FHBOSS_SUBSCRIBE_EXPIRE_TPL || '',
  state: process.env.FHBOSS_QRCODE_ENV === 'trial' ? 'trial' : process.env.FHBOSS_QRCODE_ENV === 'develop' ? 'developer' : 'formal'
});

export function notifyStatus() {
  const { appId, secret, templateId } = config();
  return {
    subscribeEnabled: Boolean(appId && secret && templateId),
    appId,
    templateConfigured: Boolean(templateId),
    reason: templateId ? (appId && secret ? '' : '缺少小程序 AppID/AppSecret') : '未配置订阅消息模板 ID（到期提醒只在站内展示）'
  };
}

/** 会员在当前 AppID 下的 openid；没有就返回空串，由调用方降级 */
function openidOf(store, memberId, appId) {
  if (!store?.db || !appId) return '';
  try {
    const row = store.db.prepare('SELECT open_id FROM wechat_identities WHERE app_id=? AND member_id=?').get(appId, memberId);
    return row?.open_id || '';
  } catch { return ''; }
}

async function accessToken() {
  const { appId, secret } = config();
  if (tokenCache.value && tokenCache.expiresAt > Date.now()) return tokenCache.value;
  const url = new URL('/cgi-bin/token', API_ORIGIN);
  url.search = new URLSearchParams({ grant_type: 'client_credential', appid: appId, secret }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const data = await response.json().catch(() => ({}));
  if (!data.access_token) throw new Error(data.errmsg || '获取 access_token 失败');
  const ttl = Math.max(120, Number(data.expires_in) || 7200) - 120;
  tokenCache = { value: data.access_token, expiresAt: Date.now() + ttl * 1000 };
  return tokenCache.value;
}

const clip = value => String(value || '').slice(0, MAX_THING) || '特惠套餐';
const expireText = iso => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return at.getFullYear() + '-' + pad(at.getMonth() + 1) + '-' + pad(at.getDate()) + ' ' + pad(at.getHours()) + ':' + pad(at.getMinutes());
};

/**
 * 发一条到期提醒。
 *
 * 返回值只说结果，不抛异常：提醒失败绝不能影响权益本身的使用与对账。
 */
export async function sendExpireNotice(store, { memberId, orderId, productName, daysLeft, remaining, expireAt }) {
  const { templateId, state } = config();
  const status = notifyStatus();
  if (!status.subscribeEnabled) return { sent: false, channel: 'in-app', reason: status.reason };
  const openid = openidOf(store, memberId, config().appId);
  if (!openid) return { sent: false, channel: 'in-app', reason: '会员没有小程序 openid（还没用微信登录过）' };
  try {
    const token = await accessToken();
    const url = new URL('/cgi-bin/message/subscribe/send', API_ORIGIN);
    url.searchParams.set('access_token', token);
    const body = {
      touser: openid,
      template_id: templateId,
      page: 'pages/package-entitlements/index?orderId=' + encodeURIComponent(orderId),
      miniprogram_state: state,
      lang: 'zh_CN',
      data: {
        thing1: { value: clip(productName) },
        number2: { value: String(Math.max(0, Number(remaining) || 0)) },
        time3: { value: expireText(expireAt) }
      }
    };
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const data = await response.json().catch(() => ({}));
    if (Number(data.errcode) === 0) return { sent: true, channel: 'subscribe-message', reason: '' };
    // 43101 = 用户拒绝接收；47003 = 模板参数不合法；40037 = 模板 ID 无效
    const hint = Number(data.errcode) === 43101 ? '会员未授权接收提醒' : (data.errmsg || '微信接口返回失败');
    return { sent: false, channel: 'in-app', reason: hint + '（' + (data.errcode || '') + '）' };
  } catch (error) {
    return { sent: false, channel: 'in-app', reason: error.message || '推送失败' };
  }
}

/** 测试用：清掉 token 缓存 */
export function resetNotifyCache() { tokenCache = { value: '', expiresAt: 0 }; }
