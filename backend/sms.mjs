/**
 * 短信发送（腾讯云 SMS 2021-01-11，TC3-HMAC-SHA256 手动签名）。
 *
 * 为什么不装官方 SDK：只用到 SendSms 一个接口，自己签一次名约 40 行，
 * 比往生产环境多塞一个几百 KB 的依赖更可控，也符合本项目「能不加依赖就不加」的口径。
 *
 * 未配置密钥时**不报错**，降级为开发模式：验证码只打到服务端日志，方便联调。
 * 这样腾讯云签名报备（运营商 7-10 个工作日）期间，两端流程都可以先跑通，
 * 拿到 SdkAppId / SignName / TemplateId 后只改 .env 即可切正式发送。
 */
import { createHash, createHmac } from 'node:crypto';

const ENDPOINT = 'sms.tencentcloudapi.com';
const SERVICE = 'sms';
const VERSION = '2021-01-11';

const sha256hex = value => createHash('sha256').update(value, 'utf8').digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value, 'utf8').digest();

export function smsConfig() {
  const secretId = String(process.env.FHBOSS_SMS_SECRET_ID || '').trim();
  const secretKey = String(process.env.FHBOSS_SMS_SECRET_KEY || '').trim();
  const sdkAppId = String(process.env.FHBOSS_SMS_SDK_APP_ID || '').trim();
  const signName = String(process.env.FHBOSS_SMS_SIGN_NAME || '').trim();
  const templateId = String(process.env.FHBOSS_SMS_TEMPLATE_ID || '').trim();
  const region = String(process.env.FHBOSS_SMS_REGION || 'ap-guangzhou').trim();
  return {
    secretId, secretKey, sdkAppId, signName, templateId, region,
    enabled: Boolean(secretId && secretKey && sdkAppId && signName && templateId)
  };
}

/** 当前实际生效的发送方式，供前端与健康检查展示 */
export function smsMode() {
  if (smsConfig().enabled) return 'tencent';
  return String(process.env.FHBOSS_SMS_DEV_CODE || '').trim() ? 'dev-fixed' : 'dev-log';
}

async function tencentSend(config, phone, code, ttlMinutes) {
  const payload = JSON.stringify({
    PhoneNumberSet: ['+86' + phone],
    SmsSdkAppId: config.sdkAppId,
    SignName: config.signName,
    TemplateId: config.templateId,
    // 模板形如：您的验证码为{1}，{2}分钟内有效。请勿泄露给他人。
    TemplateParamSet: [String(code), String(ttlMinutes)]
  });

  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10); // UTC 日期
  const contentType = 'application/json; charset=utf-8';
  const signedHeaders = 'content-type;host';
  const canonicalHeaders = `content-type:${contentType}\nhost:${ENDPOINT}\n`;
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(payload)].join('\n');
  const scope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha256hex(canonicalRequest)].join('\n');

  const secretDate = hmac('TC3' + config.secretKey, date);
  const secretService = hmac(secretDate, SERVICE);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = createHmac('sha256', secretSigning).update(stringToSign, 'utf8').digest('hex');
  const authorization = `TC3-HMAC-SHA256 Credential=${config.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(`https://${ENDPOINT}`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': contentType,
      'X-TC-Action': 'SendSms',
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': VERSION,
      'X-TC-Region': config.region
    },
    body: payload,
    signal: AbortSignal.timeout(10000),
    redirect: 'error'
  });

  let data = null;
  try { data = await response.json(); } catch { /* 非 JSON 按失败处理 */ }
  const result = data?.Response;
  if (!response.ok || !result) throw Object.assign(new Error('短信服务暂时不可用，请稍后重试'), { status: 502 });
  // 鉴权/参数类错误（AuthFailure、InvalidParameter 等）统一转成可读提示，绝不把密钥信息带出去
  if (result.Error) throw Object.assign(new Error('短信发送失败：' + String(result.Error.Message || result.Error.Code || '未知错误').slice(0, 120)), { status: 502 });
  const status = Array.isArray(result.SendStatusSet) ? result.SendStatusSet[0] : null;
  if (!status || status.Code !== 'Ok') throw Object.assign(new Error('短信发送失败：' + String(status?.Message || '未返回发送结果').slice(0, 120)), { status: 502 });
  return { serialNo: status.SerialNo || '', fee: status.Fee };
}

/**
 * 发送验证码短信。开发模式下只写日志、返回 dev=true，调用方据此可在响应里提示。
 */
export async function sendVerificationSms(phone, code, ttlMinutes = 5) {
  const config = smsConfig();
  if (!config.enabled) {
    console.log(`[sms-dev] phone=${phone} code=${code} mode=${smsMode()}（未配置腾讯云短信，仅日志输出）`);
    return { dev: true, mode: smsMode() };
  }
  const result = await tencentSend(config, phone, code, ttlMinutes);
  return { dev: false, mode: 'tencent', ...result };
}
