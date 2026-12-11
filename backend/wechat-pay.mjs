/**
 * 在线支付 v3 · 小程序 JSAPI 支付服务端客户端
 *
 * 官方文档：
 *   下单   https://pay.weixin.qq.com/doc/v3/merchant/4012791897
 *   回调   https://pay.weixin.qq.com/doc/v3/merchant/4012791900
 *   签名   https://pay.weixin.qq.com/doc/v3/merchant/4012365334
 *   公钥   https://pay.weixin.qq.com/doc/v3/merchant/4013053249
 *   退款   https://pay.weixin.qq.com/doc/v3/merchant/4012791909
 *   查退款 https://pay.weixin.qq.com/doc/v3/merchant/4012791913
 *
 * 为什么自己写而不用官方 SDK：项目零第三方依赖（package.json 无运行时依赖），
 * v3 所需能力 Node 内置 crypto 已全覆盖（RSA-SHA256 签名 + AES-256-GCM 解密）。
 *
 * 设计要点：
 * 1. 未配置齐全时 enabled=false，全部方法返回明确的「未启用」错误，不抛底层异常 ——
 *    与 wechat-shipping.mjs 的降级策略保持一致，本地联调不受影响。
 * 2. 签名密钥只从文件路径读取，绝不进环境变量明文、绝不进日志。
 * 3. 回调必须验签 + 时间窗口校验（防重放），验签失败一律拒绝，不做「宽松放行」。
 * 4. 金额单位全程为「分」。任何地方出现元都会造成 100 倍资损。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const API_ORIGIN = 'https://api.mch.weixin.qq.com';

/** 支付接口错误码 → 运营能看懂的处理建议 */
const errorHints = {
  PARAM_ERROR: '请求参数有误，请核对订单信息',
  ORDERPAID: '该订单已支付，无需重复支付',
  ORDERCLOSED: '订单已关闭，请重新下单',
  ORDER_NOT_EXIST: '渠道侧查不到该订单',
  OUT_TRADE_NO_USED: '商户订单号重复，请勿用同一单号重复下单',
  NOT_ENOUGH: '用户余额不足',
  NOTENOUGH: '用户余额不足',
  PAYMENT_METHOD_NOT_SUPPORTED: '该支付方式暂不支持',
  INVALID_REQUEST: '请求参数不合法',
  MCH_NOT_EXISTS: '商户号不存在，请核对 MCHID',
  APPID_MCHID_NOT_MATCH: 'AppID 与商户号未建立绑定关系，请先在小程序后台完成关联确认',
  NO_AUTH: '当前商户号无该接口权限，或 API 证书序列号不匹配',
  SIGN_ERROR: '签名错误：请核对商户 API 私钥与证书序列号是否配对',
  SYSTEM_ERROR: '在线支付系统繁忙，请稍后重试',
  FREQUENCY_LIMITED: '请求过于频繁，请稍后重试',
  BANK_ERROR: '银行侧异常，请稍后重试或更换支付方式',
  USERPAYING: '用户支付中，请勿重复下单',
  TRADE_ERROR: '交易异常，请稍后重试',
  // 以下为退款接口错误码
  INVALID_TRANSACTIONID: '渠道交易单号不合法，请核对订单',
  REFUND_NOT_ENOUGH: '商户可用退款余额不足',
  REFUND_FEE_INVALID: '退款金额超过可退金额',
  INVALID_REFUND_STATUS: '退款单状态异常，请到商户平台核对',
  OUT_REFUND_NO_USED: '商户退款单号重复，请勿用同一单号重复申请',
  REFUND_NOT_EXIST: '渠道侧查不到该退款单',
  REFUND_PROCESSING: '退款处理中，请稍后查询结果',
  REFUND_ABNORMAL: '退款异常（原账户已注销等），需到商户平台人工处理',
  REFUND_CLOSED: '退款已关闭，需重新发起'
};

export function describeError(code, message) {
  const hint = errorHints[String(code || '')];
  if (hint) return hint + (message && message !== code ? '（' + message + '）' : '');
  return '在线支付返回错误（' + (code || '未知') + '）' + (message ? '：' + message : '');
}

export class WechatPayError extends Error {
  constructor(code, message, httpStatus = 0) {
    super(describeError(code, message));
    this.name = 'WechatPayError';
    this.code = String(code || '');
    this.httpStatus = httpStatus;
    // 系统繁忙/频率限制可重试；签名、参数、权限类错误重试无意义
    this.retryable = ['SYSTEM_ERROR', 'FREQUENCY_LIMITED', 'BANK_ERROR'].includes(this.code);
  }
}

/** 按字节安全截断（description 限 128 字节，中文占 3 字节） */
export function clampBytes(text, maxBytes = 128) {
  let out = '';
  let used = 0;
  for (const ch of String(text || '')) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

/** 从环境变量读取配置。所有敏感值都是「路径」或「32位密钥」，不落日志。 */
export function wechatPayConfigFromEnv() {
  return {
    appId: process.env.FHBOSS_WECHAT_APPID || '',
    mchId: process.env.FHBOSS_WECHAT_MCHID || '',
    certSerial: process.env.FHBOSS_WECHAT_CERT_SERIAL || '',
    privateKeyPath: process.env.FHBOSS_WECHAT_PRIVATE_KEY_PATH || '',
    apiV3Key: process.env.FHBOSS_WECHAT_APIV3_KEY || '',
    signMode: process.env.FHBOSS_WECHAT_SIGN_MODE || 'public-key',
    publicKeyPath: process.env.FHBOSS_WECHAT_PUBLIC_KEY_PATH || '',
    publicKeyId: process.env.FHBOSS_WECHAT_PUBLIC_KEY_ID || '',
    notifyUrl: process.env.FHBOSS_WECHAT_PAY_NOTIFY_URL || '',
    refundNotifyUrl: process.env.FHBOSS_WECHAT_REFUND_NOTIFY_URL || '',
    descPrefix: process.env.FHBOSS_WECHAT_PAY_DESC_PREFIX || '订单',
    disabled: process.env.FHBOSS_WECHAT_PAY === '0'
  };
}

/**
 * 在线支付是否可用（供收银台判断是否展示「在线支付」按钮）。
 * 结果按开关+配置项缓存；私钥/公钥文件缺失时返回 false 而不抛错。
 */
let enabledCache = null;
export function wechatPayEnabled() {
  const key = [process.env.FHBOSS_WECHAT_PAY, process.env.FHBOSS_WECHAT_APPID, process.env.FHBOSS_WECHAT_MCHID,
    process.env.FHBOSS_WECHAT_CERT_SERIAL, process.env.FHBOSS_WECHAT_PRIVATE_KEY_PATH,
    process.env.FHBOSS_WECHAT_APIV3_KEY, process.env.FHBOSS_WECHAT_PUBLIC_KEY_PATH].join('|');
  if (enabledCache && enabledCache.key === key) return enabledCache.value;
  let value = false;
  try { value = createWechatPay(wechatPayConfigFromEnv()).enabled === true; } catch { value = false; }
  enabledCache = { key, value };
  return value;
}

export function createWechatPay(options = {}, fetcher = fetch) {
  const appId = String(options.appId || '');
  const mchId = String(options.mchId || '');
  const certSerial = String(options.certSerial || '').toUpperCase();
  const apiV3Key = String(options.apiV3Key || '');
  const notifyUrl = String(options.notifyUrl || '');
  const descPrefix = String(options.descPrefix || '订单');

  let privateKey = null;
  let publicKey = null;
  const loadIssues = [];

  // 商户私钥：只从文件读，缺文件就是硬错误（不能拿占位值糊过去）
  if (options.privateKeyPath) {
    try {
      privateKey = crypto.createPrivateKey(fs.readFileSync(options.privateKeyPath, 'utf8'));
    } catch (error) {
      loadIssues.push('商户 API 私钥读取失败：' + (error.code || error.message));
    }
  }

  // 序列号由证书颁发，无法从私钥推导，只能校验格式；配对关系只能在首次调用时由渠道侧报错发现
  if (privateKey && certSerial && !/^[0-9A-F]{16,64}$/.test(certSerial)) {
    loadIssues.push('证书序列号格式不正确（应为 16–64 位十六进制）');
  }

  // 微信支付公钥（新商户默认模式），用于回调验签
  if (options.publicKeyPath) {
    try {
      publicKey = crypto.createPublicKey(fs.readFileSync(options.publicKeyPath, 'utf8'));
    } catch (error) {
      loadIssues.push('微信支付公钥读取失败：' + (error.code || error.message));
    }
  }

  const missing = [];
  if (!/^wx[a-zA-Z0-9]{16}$/.test(appId)) missing.push('AppID');
  if (!/^\d{8,16}$/.test(mchId)) missing.push('商户号 MCHID');
  if (!certSerial) missing.push('API 证书序列号');
  if (!privateKey) missing.push('商户 API 私钥');
  if (!/^[a-zA-Z0-9]{32}$/.test(apiV3Key)) missing.push('APIv3 密钥（32 位）');
  if (!/^https:\/\//.test(notifyUrl)) missing.push('回调地址（须 HTTPS）');

  const configured = missing.length === 0 && loadIssues.length === 0;
  const enabled = configured && options.disabled !== true;

  function status() {
    return {
      enabled,
      configured,
      appId,
      mchId: mchId ? mchId.replace(/^(\d{3})\d+(\d{3})$/, '$1****$2') : '',
      certSerial: certSerial ? certSerial.slice(0, 8) + '…' : '',
      signMode: options.signMode || 'public-key',
      notifyUrl,
      refundNotifyUrl: String(options.refundNotifyUrl || ''),
      missing,
      issues: loadIssues,
      reason: enabled
        ? ''
        : options.disabled === true
          ? '已通过环境变量关闭在线支付（FHBOSS_WECHAT_PAY=0）'
          : '在线支付未配置齐全：缺 ' + [...missing, ...loadIssues].join('、')
    };
  }

  function assertEnabled() {
    if (!enabled) throw new WechatPayError('NOT_CONFIGURED', status().reason);
  }

  /** 生成请求签名（v3 规范：METHOD\nURL\n时间戳\n随机串\n报文主体\n） */
  function signRequest(method, urlPath, body) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomBytes(16).toString('hex').toUpperCase();
    const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(message, 'utf8'), privateKey).toString('base64');
    const authorization = 'WECHATPAY2-SHA256-RSA2048 ' + [
      `mchid="${mchId}"`,
      `nonce_str="${nonce}"`,
      `signature="${signature}"`,
      `timestamp="${timestamp}"`,
      `serial_no="${certSerial}"`
    ].join(',');
    return { authorization, timestamp, nonce };
  }

  async function request(method, urlPath, payload) {
    assertEnabled();
    const body = payload ? JSON.stringify(payload) : '';
    const { authorization } = signRequest(method, urlPath, body);
    const headers = {
      Authorization: authorization,
      Accept: 'application/json',
      'User-Agent': 'fhboss-mall/1.0'
    };
    if (body) headers['Content-Type'] = 'application/json';

    let response;
    try {
      response = await fetcher(API_ORIGIN + urlPath, { method, headers, body: body || undefined });
    } catch (error) {
      throw new WechatPayError('NETWORK_ERROR', '无法连接在线支付：' + error.message);
    }

    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 200) };
      }
    }

    if (!response.ok) {
      throw new WechatPayError(data.code || 'HTTP_' + response.status, data.message || '', response.status);
    }
    return data;
  }

  /**
   * JSAPI/小程序下单。
   * 金额单位：分。返回 prepay_id，有效期约 2 小时。
   */
  async function jsapiTransaction({ outTradeNo, description, amountCents, openid, attach }) {
    if (!outTradeNo || String(outTradeNo).length > 32) throw new WechatPayError('PARAM_ERROR', '商户订单号须为 1–32 字符');
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new WechatPayError('PARAM_ERROR', '支付金额必须是正整数（单位：分）');
    if (!openid) throw new WechatPayError('PARAM_ERROR', '缺少用户 openid，无法发起小程序支付');

    const payload = {
      appid: appId,
      mchid: mchId,
      description: clampBytes(description || `${descPrefix}-商品订单`, 128),
      out_trade_no: String(outTradeNo),
      notify_url: notifyUrl,
      amount: { total: amountCents, currency: 'CNY' },
      payer: { openid }
    };
    if (attach) payload.attach = clampBytes(attach, 127);

    const data = await request('POST', '/v3/pay/transactions/jsapi', payload);
    if (!data.prepay_id) throw new WechatPayError('PARAM_ERROR', '微信未返回 prepay_id');
    return { prepayId: data.prepay_id, outTradeNo: String(outTradeNo) };
  }

  /**
   * 生成小程序 wx.requestPayment 所需参数。
   * 二次签名串固定为：appId\n时间戳\n随机串\npackage\n
   */
  function buildPayParams(prepayId, timestampOverride) {
    assertEnabled();
    if (!prepayId) throw new WechatPayError('PARAM_ERROR', '缺少 prepay_id');
    const timeStamp = String(timestampOverride || Math.floor(Date.now() / 1000));
    const nonceStr = crypto.randomBytes(16).toString('hex').toUpperCase();
    const pkg = 'prepay_id=' + prepayId;
    const message = `${appId}\n${timeStamp}\n${nonceStr}\n${pkg}\n`;
    const paySign = crypto.sign('RSA-SHA256', Buffer.from(message, 'utf8'), privateKey).toString('base64');
    return { timeStamp, nonceStr, package: pkg, signType: 'RSA', paySign };
  }

  /** 按商户订单号查单（对账、补单用） */
  async function queryByOutTradeNo(outTradeNo) {
    const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(mchId)}`;
    return request('GET', path);
  }

  /** 关闭订单（用户放弃支付、超时未付时调用，避免单号占用） */
  async function closeOrder(outTradeNo) {
    const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}/close`;
    await request('POST', path, { mchid: mchId });
    return true;
  }

  /**
   * 申请退款（原路退回）。
   *
   * 金额单位：分。`totalCents` 是原订单总额，`refundCents` 是本次退款金额；
   * 微信会按 total 校验累计退款是否超额，所以 total 必须是下单时的原金额。
   *
   * 幂等：out_refund_no 由商户生成且唯一，重复提交同一单号微信返回同一笔退款结果，
   * 因此「调用超时 → 重试」不会造成重复退款，前提是重试必须复用原单号。
   */
  async function createRefund({ outTradeNo, transactionId, outRefundNo, reason, refundCents, totalCents, notifyUrl: refundNotifyUrl }) {
    if (!outTradeNo && !transactionId) throw new WechatPayError('PARAM_ERROR', '退款须提供商户订单号或渠道交易单号');
    if (!outRefundNo || String(outRefundNo).length > 64) throw new WechatPayError('PARAM_ERROR', '商户退款单号须为 1–64 字符');
    if (!Number.isInteger(refundCents) || refundCents <= 0) throw new WechatPayError('PARAM_ERROR', '退款金额必须是正整数（单位：分）');
    if (!Number.isInteger(totalCents) || totalCents < refundCents) throw new WechatPayError('PARAM_ERROR', '原订单金额必须不小于退款金额');

    const payload = {
      out_refund_no: String(outRefundNo),
      amount: { refund: refundCents, total: totalCents, currency: 'CNY' }
    };
    if (outTradeNo) payload.out_trade_no = String(outTradeNo);
    if (transactionId) payload.transaction_id = String(transactionId);
    if (reason) payload.reason = clampBytes(reason, 80);

    const target = refundNotifyUrl === undefined ? String(options.refundNotifyUrl || '') : String(refundNotifyUrl || '');
    if (/^https:\/\//.test(target)) payload.notify_url = target;

    const data = await request('POST', '/v3/refund/domestic/refunds', payload);
    if (!data.refund_id && !data.status) throw new WechatPayError('PARAM_ERROR', '微信未返回退款单信息');
    return {
      refundId: String(data.refund_id || ''),
      outRefundNo: String(data.out_refund_no || outRefundNo),
      status: String(data.status || ''),
      refundCents: Number(data.amount?.refund ?? refundCents),
      totalCents: Number(data.amount?.total ?? totalCents),
      successTime: data.success_time ? String(data.success_time) : '',
      channel: String(data.channel || ''),
      raw: data
    };
  }

  /** 按商户退款单号查询退款结果（退款是异步的，银行卡渠道可能返回 PROCESSING） */
  async function queryRefund(outRefundNo) {
    if (!outRefundNo) throw new WechatPayError('PARAM_ERROR', '缺少商户退款单号');
    const data = await request('GET', `/v3/refund/domestic/refunds/${encodeURIComponent(outRefundNo)}`);
    return {
      refundId: String(data.refund_id || ''),
      outRefundNo: String(data.out_refund_no || outRefundNo),
      status: String(data.status || ''),
      refundCents: Number(data.amount?.refund ?? 0),
      totalCents: Number(data.amount?.total ?? 0),
      successTime: data.success_time ? String(data.success_time) : '',
      channel: String(data.channel || ''),
      raw: data
    };
  }

  /**
   * 回调验签。
   * 时间窗口 5 分钟防重放；验签失败直接拒绝，不做宽松放行。
   * 支持两种验签源：微信支付公钥（serial 以 PUB_KEY_ID_ 开头）/ 平台证书。
   */
  function verifyNotify(headers = {}, rawBody = '') {
    assertEnabled();
    const timestamp = String(headers['wechatpay-timestamp'] || '');
    const nonce = String(headers['wechatpay-nonce'] || '');
    const signature = String(headers['wechatpay-signature'] || '');
    const serial = String(headers['wechatpay-serial'] || '');

    if (!timestamp || !nonce || !signature) {
      return { valid: false, reason: '回调缺少签名头（wechatpay-signature/timestamp/nonce）' };
    }

    const skew = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (!Number.isFinite(skew) || skew > 300) {
      return { valid: false, reason: '回调时间戳超出 5 分钟窗口，疑似重放' };
    }

    // 公钥模式：serial 形如 PUB_KEY_ID_xxx，用微信支付公钥验签
    // 平台证书模式：serial 是证书序列号，需用对应平台证书验签（本项目未内置下载器）
    const isPublicKeyMode = serial.startsWith('PUB_KEY_ID_');
    const key = isPublicKeyMode ? publicKey : null;

    if (!key) {
      return {
        valid: false,
        reason: isPublicKeyMode
          ? '未配置微信支付公钥（FHBOSS_WECHAT_PUBLIC_KEY_PATH），无法验签'
          : '平台证书模式需先下载并配置对应平台证书，当前仅支持微信支付公钥模式'
      };
    }
    if (options.publicKeyId && isPublicKeyMode && serial !== options.publicKeyId) {
      return { valid: false, reason: '回调公钥 ID 与配置不一致（配置 ' + options.publicKeyId + '，收到 ' + serial + '）' };
    }

    const message = `${timestamp}\n${nonce}\n${rawBody}\n`;
    let valid = false;
    try {
      valid = crypto.verify('RSA-SHA256', Buffer.from(message, 'utf8'), key, Buffer.from(signature, 'base64'));
    } catch (error) {
      return { valid: false, reason: '验签计算失败：' + error.message };
    }
    return valid ? { valid: true, serial } : { valid: false, reason: '验签不通过，报文可能被篡改' };
  }

  /**
   * 解密回调 resource（AES-256-GCM）。
   * ciphertext base64 解码后，末 16 字节是 authTag，其余是密文。
   */
  function decryptResource(resource = {}) {
    assertEnabled();
    if (resource.algorithm && resource.algorithm !== 'AEAD_AES_256_GCM') {
      throw new WechatPayError('PARAM_ERROR', '不支持的回调加密算法：' + resource.algorithm);
    }
    if (!resource.ciphertext || !resource.nonce) {
      throw new WechatPayError('PARAM_ERROR', '回调密文缺少 ciphertext/nonce');
    }
    const raw = Buffer.from(resource.ciphertext, 'base64');
    if (raw.length <= 16) throw new WechatPayError('PARAM_ERROR', '回调密文长度异常');
    const authTag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(0, raw.length - 16);

    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(resource.nonce, 'utf8'));
    decipher.setAuthTag(authTag);
    if (resource.associated_data) decipher.setAAD(Buffer.from(resource.associated_data, 'utf8'));

    let plain;
    try {
      plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (error) {
      throw new WechatPayError('DECRYPT_FAILED', '回调解密失败，请核对 APIv3 密钥：' + error.message);
    }
    try {
      return JSON.parse(plain);
    } catch {
      throw new WechatPayError('DECRYPT_FAILED', '回调解密后不是合法 JSON');
    }
  }

  return {
    status,
    enabled,
    jsapiTransaction,
    buildPayParams,
    queryByOutTradeNo,
    closeOrder,
    createRefund,
    queryRefund,
    verifyNotify,
    decryptResource,
    /** 测试用：确认私钥/公钥加载是否正常，不泄漏内容 */
    diagnostics() {
      return {
        ...status(),
        privateKeyLoaded: Boolean(privateKey),
        publicKeyLoaded: Boolean(publicKey),
        apiV3KeyValid: /^[a-zA-Z0-9]{32}$/.test(apiV3Key)
      };
    }
  };
}
