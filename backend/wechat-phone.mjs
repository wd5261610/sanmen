/**
 * 微信小程序「手机号快速验证组件」换取手机号。
 *
 * 前端 <button open-type="getPhoneNumber" bindgetphonenumber="...">
 * 会拿到 e.detail.code，后端拿这个 code 去换手机号：
 *   POST https://api.weixin.qq.com/wxa/business/getuserphonenumber?access_token=...
 *
 * 相比老的 encryptedData + iv 解密方案，code 方案不需要 session_key，
 * 也就不必在登录时把 session_key 落库（安全性更好），且基础库 2.21.2+ 已全面支持。
 * access_token 复用 wechat-token.mjs 的进程内单例，避免与发货/快递模块互相顶掉。
 */
import { fail } from './domain.mjs';
import { tokenProviderFor } from './wechat-token.mjs';

const API = 'https://api.weixin.qq.com';

export function createWechatPhone(options = {}, fetcher = fetch) {
  const tokens = tokenProviderFor({ appId: options.appId || '', secret: options.secret || '' }, fetcher);
  const configured = tokens.configured;

  async function exchange(code) {
    if (!configured) fail('微信登录尚未配置，暂时无法获取手机号', 503);
    if (typeof code !== 'string' || !/^[a-zA-Z0-9_-]{8,256}$/.test(code)) fail('手机号凭证格式不正确');

    for (const force of [false, true]) {
      const token = await tokens.get(force);
      const response = await fetcher(`${API}/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(8000),
        redirect: 'error'
      });
      let data = null;
      try { data = await response.json(); } catch { /* 非 JSON 按失败处理 */ }
      if (!response.ok) fail('微信手机号服务暂时不可用，请稍后重试', 502);

      // 40001/42001 = access_token 失效，强刷一次再试
      const errcode = Number(data?.errcode || 0);
      if ([40001, 42001].includes(errcode) && !force) { tokens.reset(); continue; }
      if (errcode) fail('获取手机号失败（errcode=' + errcode + '），请重试', 400);

      const info = data?.phone_info || {};
      const phone = String(info.purePhoneNumber || info.phoneNumber || '').replace(/\D/g, '');
      if (!/^1[3-9]\d{9}$/.test(phone)) fail('微信未返回有效手机号，请重试', 502);
      return phone;
    }
    fail('微信手机号服务暂时不可用，请稍后重试', 502);
  }

  return { exchange, configured };
}
