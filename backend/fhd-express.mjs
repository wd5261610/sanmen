/**
 * 风火递开放平台 · 服务端客户端（按官方接口文档重写，2026-12-03）
 *
 * 文档：https://open.fhd001.com/cloud.html#/tenant（接口文档 PDF 在 osscdn.fhd001.com/fhdcloud/doc/）
 *
 * ⚠️ 与 2026-11-28 那版骨架的根本差别：风火递**没有「服务端取号并返回面单」的接口**。
 *   它的模型是「把订单推给风火递 → 人在风火递 App/PC/小程序里打单 → 打完回调把单号还给我们」。
 *   所以本文件不再提供 createWaybill/getWaybill 这类取号方法（保留同名桩，调用即报错，
 *   避免业务层静默发到错误通道），真正的打单入口是 fhd-sync.mjs 的 pushOrderToFhd()。
 *
 * 签名（1.2 节）：把所有业务参数按参数名升序拼成 `key+value` 串，前后各拼一次 psecret，
 *   用 psecret 初始化 HMAC_MD5，取十六进制（大小写不敏感）。示例：
 *   psecret + 'nonceStr' + nonceStr + 'params' + params + 'pid' + pid + 'time' + time + psecret
 *
 * 回调验签（订单通知文档 1.2）：同样的算法，业务参数名为 body（原始 JSON 字符串），
 *   公共参数为 pid / timestamp(秒) / nonceStr。
 */
import { createHmac, randomBytes } from 'node:crypto';

const API_ORIGIN = 'https://openapi.fhd001.com';
const AUTH_PAGE = '/page/merchantAuth.html';

/** 文字错误码 → 运营能看懂的处置建议 */
const HINTS = {
  1000: '公共参数错误：检查 pid / time / nonceStr / sign 是否齐全',
  1001: '参数错误：检查推送报文里的必填字段（常见是收件人省市区或 orders 明细缺失）',
  1002: '风火递服务不可用，稍后重试',
  1003: '风火递业务处理失败：多为商户未授权、商户被禁用或面单账号异常',
  '401': '签名校验失败：核对 FHD_PSECRET',
  '403': '该应用没有此接口权限，需要在开放平台申请开通',
  '404': '接口路径不存在：核对版本号（部分接口是 /order/v2/）',
  '429': '调用频率超限，降低推送频率后重试'
};

export class FhdError extends Error {
  constructor(code, message, extra = {}) {
    const key = String(code ?? '');
    const hint = HINTS[key] || HINTS[key.split('/')[0]] || ('风火递返回错误（code=' + key + '）');
    super(message ? hint + '：' + message : hint);
    this.name = 'FhdError';
    this.code = code;
    this.scode = extra.scode;
    this.rawMessage = message || '';
  }
}

export function fhdConfigFromEnv() {
  return {
    pid: String(process.env.FHD_PID || '').trim(),
    psecret: String(process.env.FHD_PSECRET || '').trim(),
    origin: String(process.env.FHD_API_ORIGIN || API_ORIGIN).trim().replace(/\/+$/, ''),
    disabled: process.env.FHBOSS_FHD_EXPRESS === '0',
    timeoutMs: Number(process.env.FHD_TIMEOUT_MS) || 15000
  };
}

/**
 * 通用签名：键名升序 → `key+value` 拼接 → 前后各拼一次密钥 → HMAC_MD5 十六进制。
 * 接口调用（pid/time/nonceStr/params）与回调验签（pid/timestamp/nonceStr/body）共用这一套。
 */
export function fhdSign(payload, secret) {
  const keys = Object.keys(payload)
    .filter(key => key !== 'sign' && payload[key] !== undefined && payload[key] !== null)
    .sort();
  const joined = keys.map(key => key + payload[key]).join('');
  return createHmac('md5', String(secret)).update(String(secret) + joined + String(secret), 'utf8').digest('hex');
}

const nonce = () => randomBytes(16).toString('hex');

const text = value => String(value ?? '').trim();

/** 风火递的 rcode/scode 语义：rcode 0 = 成功；失败时 data 里才是错误描述 */
function failureOf(body) {
  if (!body || typeof body !== 'object') return null;
  const rcode = Number(body.rcode ?? 0);
  if (rcode === 0) return null;
  const data = body.data;
  const dataText = typeof data === 'string' ? text(data) : text(data?.msg || data?.message || data?.errorMsg || '');
  // data 经常只有一句「请求异常」，真正的原因在 errorCodeFinal / errorMsg 里
  // （实测：商品编号超长 → errorCodeFinal=商品编号太长了）。拼上去，否则排查要靠抓包。
  const final = text(body.errorCodeFinal || '');
  const message = text(body.errorMsg || '');
  const extra = [final, message].filter(part => part && part !== dataText && !part.startsWith(dataText)).join('；');
  const detail = [dataText, extra].filter(Boolean).join('：');
  return new FhdError(rcode + '/' + Number(body.scode ?? 0), detail, { scode: Number(body.scode ?? 0), errorCodeFinal: final, errorMsg: message });
}

export function createFhdClient(options = {}, fetcher = fetch) {
  const pid = text(options.pid);
  const psecret = text(options.psecret);
  const origin = text(options.origin || API_ORIGIN).replace(/\/+$/, '');
  const timeoutMs = Number(options.timeoutMs) || 15000;
  const configured = Boolean(pid && psecret);
  const enabled = configured && options.disabled !== true;

  function status() {
    const missing = [];
    if (!pid) missing.push('FHD_PID');
    if (!psecret) missing.push('FHD_PSECRET');
    return {
      provider: 'fhd',
      enabled,
      configured,
      pid: pid || '',
      origin,
      secretTail: psecret ? '****' + psecret.slice(-4) : '',
      reason: enabled ? '' : options.disabled === true ? '已通过 FHBOSS_FHD_EXPRESS=0 关闭风火递通道' : '未配置 ' + missing.join(' / ')
    };
  }

  /** POST 表单：pid / time / nonceStr / params(json) / sign */
  async function call(path, params = {}) {
    if (!enabled) throw Object.assign(new Error('风火递通道未启用：' + status().reason), { status: 409 });
    const paramsJson = JSON.stringify(params || {});
    const time = String(Date.now());
    const nonceStr = nonce();
    const sign = fhdSign({ nonceStr, params: paramsJson, pid, time }, psecret);
    const form = new URLSearchParams({ pid, time, nonceStr, params: paramsJson, sign });

    const response = await fetcher(origin + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error'
    });
    if (!response.ok) throw new FhdError('HTTP ' + response.status, 'HTTP ' + response.status);
    let body;
    try { body = await response.json(); } catch { throw new FhdError(502, '风火递返回非 JSON'); }
    const failure = failureOf(body);
    if (failure) throw failure;
    return body.data ?? null;
  }

  /** 3.1 商户授权地址：把链接给实际打单的人，用微信扫一次即绑定（二维码一次性） */
  function merchantAuthUrl({ merchantId, merchantName, redirectUri } = {}) {
    const query = new URLSearchParams({ pid, merchantId: text(merchantId), merchantName: text(merchantName) });
    if (text(redirectUri)) query.set('redirectUri', text(redirectUri));
    return origin + AUTH_PAGE + '?' + query.toString();
  }

  /** 3.2 商户列表（看 bindStatus：0 已绑定 / 1 未绑定） */
  const getMerchants = ({ page = 1, pageSize = 40 } = {}) => call('/order/v2/getMerchants.do', { page, pageSize });

  /** 3.3 单个商户 */
  const getMerchant = merchantId => call('/order/v2/getMerchant.do', { merchantId: text(merchantId) });

  /**
   * 解绑商户：扫错微信时用（实测 2026-12-03）。
   * 注意路径是 `unBindMerchant`——**大写 B**；小写 `unbindMerchant` 返回 404，
   * 文档里没写这条，靠试出来，别再改成小写。
   */
  const unbindMerchant = merchantId => call('/order/v2/unBindMerchant.do', { merchantId: text(merchantId) });

  /** 3.8 推送交易（订单商城）：一条交易带多条订单明细 */
  const pushTrade = ({ merchantId, trade } = {}) => call('/order/v2/pushMerchantTrade.do', { merchantId: text(merchantId), trade });

  /** 2.1 物流公司列表：[{ name, code }] */
  const getLogisticsCompanies = async () => {
    const data = await call('/order/getLogisticsCompanyList.do', {});
    return Array.isArray(data) ? data : [];
  };

  /** 3.9 交易物流查询：靠 tradeId 反查单号与轨迹 */
  const searchTradeLogistics = ({ merchantId, tradeId, isSplit = false } = {}) =>
    call('/order/v2/searchMerchantTradeLogistics.do', { merchantId: text(merchantId), tradeId: text(tradeId), isSplit: Boolean(isSplit) });

  /**
   * 回调验签。headers 走 Node 的 req.headers（键名已小写）。
   * 未配置密钥时返回 verified=false + reason，由业务层决定「只标记不拒收」还是直接拒绝。
   */
  function verifyNotify(headers = {}, rawBody = '') {
    if (!configured) return { verified: false, reason: 'not-configured' };
    const header = key => text(headers[key] ?? headers[key.toLowerCase()] ?? headers[key.toUpperCase()]);
    const gotPid = header('pid');
    const timestamp = header('timestamp');
    const nonceStr = header('nonceStr') || header('noncestr');
    const sign = (header('sign') || '').toLowerCase();
    if (!gotPid || !timestamp || !nonceStr || !sign) return { verified: false, reason: 'missing-signature' };
    if (gotPid !== pid) return { verified: false, reason: 'pid-mismatch' };
    const expect = fhdSign({ body: rawBody, nonceStr, pid: gotPid, timestamp }, psecret).toLowerCase();
    return expect === sign ? { verified: true, reason: '' } : { verified: false, reason: 'sign-mismatch' };
  }

  /**
   * 发货回调验签（订单发货接口文档 1.3）：表单里的 pid/time/nonceStr/params/sign，
   * 签名规则与调接口完全一致，参数名就是 time 而不是 timestamp。
   */
  function verifySignedParams(input = {}) {
    if (!configured) return { verified: false, reason: 'not-configured' };
    const gotPid = text(input.pid);
    const time = text(input.time);
    const nonceStr = text(input.nonceStr || input.noncestr);
    const params = text(input.params);
    const sign = text(input.sign).toLowerCase();
    if (!gotPid || !time || !nonceStr || !sign) return { verified: false, reason: 'missing-signature' };
    if (gotPid !== pid) return { verified: false, reason: 'pid-mismatch' };
    const expect = fhdSign({ nonceStr, params, pid: gotPid, time }, psecret).toLowerCase();
    return expect === sign ? { verified: true, reason: '' } : { verified: false, reason: 'sign-mismatch' };
  }

  /** 兼容旧调用点的占位：风火递不做服务端取号，取号入口已在业务层改成「推送到风火递」 */
  const noWaybill = () => { throw new FhdError('NO_WAYBILL_API', '风火递不支持服务端取号：请在发货面板点「推送到风火递」，在风火递端打单后单号会自动回传'); };

  async function deliveryCompanies() {
    const rows = await getLogisticsCompanies();
    return { ok: true, list: rows.map(row => ({ id: row.code, name: row.name, canUseCash: false, cashBizId: '', services: [] })) };
  }

  return {
    status,
    merchantAuthUrl,
    getMerchants,
    getMerchant,
    unbindMerchant,
    pushTrade,
    getLogisticsCompanies,
    searchTradeLogistics,
    verifyNotify,
    verifySignedParams,
    deliveryCompanies,
    accounts: async () => ({ ok: true, list: [] }),
    createWaybill: noWaybill,
    getWaybill: noWaybill,
    cancelWaybill: noWaybill,
    queryPath: noWaybill,
    _reset() {}
  };
}

/** 旧名字保留，避免其它调用点 import 报错 */
export const createFhdExpress = createFhdClient;
export const fhdExpressConfigFromEnv = fhdConfigFromEnv;
