/**
 * 微信小程序「发货信息管理」服务端客户端
 *
 * 官方文档：https://developers.weixin.qq.com/miniprogram/dev/server/API/order_shipping/
 *
 * 为什么必须接：小程序接入在线支付后，订单资金默认处于「冻结」状态；
 * 只有把发货信息录入微信，用户在订单中心确认收货（或超时自动确认）后，
 * 资金才会解冻结算。本地把订单标成「已发货」对渠道侧没有任何作用。
 *
 * 设计要点：
 * 1. 未配置 AppID/AppSecret 时全部方法返回 skipped，不抛错 —— 本地联调、演示环境照常跑。
 * 2. access_token 内存缓存（微信有效期 7200s，提前 120s 失效）。
 * 3. access_token 报失效（40001/42001）时强制刷新并重试一次。
 * 4. 运力 ID 列表优先取微信接口，失败回落到内置常用表（管理端下拉要用）。
 */
import { fail } from './domain.mjs';
import { tokenProviderFor } from './wechat-token.mjs';

const API_ORIGIN = 'https://api.weixin.qq.com';

/**
 * 运力 ID 兜底表。微信 `get_delivery_list` 返回 1500+ 条，
 * 线上应在管理端点一次「刷新快递公司」把完整表缓存下来；
 * 这张表只覆盖国内电商实际会用到的高频项，用于接口不可用时降级。
 */
export const courierFallback = [
  { id: 'SF', name: '顺丰速运' },
  { id: 'JD', name: '京东快递' },
  { id: 'JDL', name: '京东物流' },
  { id: 'ZTO', name: '中通快递' },
  { id: 'YTO', name: '圆通速递' },
  { id: 'YD', name: '韵达速递' },
  { id: 'STO', name: '申通快递' },
  { id: 'EMS', name: '中国邮政速递物流' },
  { id: 'YZPY', name: '邮政快递包裹' },
  { id: 'JTSD', name: '极兔速递' },
  { id: 'DBKD', name: '德邦快递' },
  { id: 'DBL', name: '德邦物流' },
  { id: 'CNSD', name: '菜鸟速递' },
  { id: 'BEST', name: '百世快递' },
  { id: 'HTKY', name: '百世快运' },
  { id: 'ANE', name: '安能物流' },
  { id: 'ANEKY', name: '安能快运' },
  { id: 'KYSY', name: '跨越速运' },
  { id: 'SXJD', name: '顺心捷达' },
  { id: 'ZTOKY', name: '中通快运' },
  { id: 'YDKY', name: '韵达快运' },
  { id: 'BTWL', name: '百世物流' },
  { id: 'YMDD', name: '壹米滴答' },
  { id: 'ZJS', name: '宅急送' },
  { id: 'XFEX', name: '信丰物流' },
  { id: 'HHTT', name: '天天快递' },
  { id: 'SURE', name: '速尔快递' },
  { id: 'GTO', name: '国通快递' },
  { id: 'UC', name: '优速快递' },
  { id: 'PJ', name: '品骏快递' },
  { id: 'OTHER', name: '其他快递' }
];

/** 物流模式枚举，与渠道侧 logistics_type 一一对应 */
export const logisticsTypes = { express: 1, local: 2, virtual: 3, pickup: 4 };
export const logisticsTypeNames = { 1: '快递配送', 2: '同城配送', 3: '虚拟商品', 4: '用户自提' };

/** 微信错误码 → 运营能看懂的处理建议 */
const errcodeHints = {
  '-1': '微信服务繁忙，请稍后重试',
  '10060001': '渠道侧查不到这笔支付单：请确认订单是否真的通过在线支付完成',
  '10060002': '该支付单已完成发货，无需重复上传',
  '10060003': '该支付单已用过「重新发货」机会，只能改回原物流信息',
  '10060004': '该支付单当前状态不可发货（可能已退款或已关闭）',
  '10060005': '物流类型不合法',
  '10060006': '非快递发货不允许分拆发货',
  '10060007': '分拆发货必须提供 is_all_delivered',
  '10060008': '商品描述不能为空',
  '10060009': '商品描述超长（限 120 字）',
  '10060012': '微信系统错误，请稍后重试',
  '10060014': '请求参数错误',
  '10060019': '微信系统错误，请稍后重试',
  '10060020': '缺少商品描述，无法完成发货',
  '10060024': '物流信息超过 15 条',
  '10060025': '快递公司编码过长',
  '10060026': '运单号过长（限 128 字节）',
  '10060031': '该支付单不属于此用户，请检查 openid',
  '268485194': '订单单号类型非法',
  '268485195': '使用支付单号时 transaction_id 不能为空',
  '268485196': '使用商户单号时 mchid 不能为空',
  '268485197': '使用商户单号时 out_trade_no 不能为空',
  '268485216': '上传时间格式非法，须为 RFC3339',
  '268485224': '发货模式非法',
  '268485226': '快递发货时运单号不能为空',
  '268485227': '快递发货时快递公司编码不能为空',
  '268485228': '统一发货模式下物流列表长度必须为 1',
  '40001': 'AppSecret 配置错误，access_token 获取失败',
  '40013': 'AppID 配置错误',
  '40125': 'AppSecret 不正确',
  '40164': '调用 IP 不在小程序后台的 IP 白名单内，请到「开发管理-开发设置-IP 白名单」添加服务器出口 IP',
  '41002': '缺少 appid',
  '45009': '接口调用超过每日上限'
};

export function describeErrcode(errcode) {
  const key = String(errcode ?? '');
  return errcodeHints[key] || '微信接口返回错误（errcode=' + key + '）';
}

/** 带微信错误码的异常，供上层区分「可重试」与「不可重试」 */
export class WechatShippingError extends Error {
  constructor(errcode, errmsg) {
    super(describeErrcode(errcode) + (errmsg && errmsg !== 'ok' ? '（' + errmsg + '）' : ''));
    this.name = 'WechatShippingError';
    this.errcode = Number(errcode);
    // 系统繁忙、token 过期属可重试；参数类错误重试也没用
    this.retryable = [-1, 10060012, 10060019, 40001, 42001, -2].includes(this.errcode);
  }
}

/** RFC3339 时间戳（+08:00）。微信要求 upload_time 严格符合该格式，且更新时必须比上次新。 */
export function rfc3339(value = new Date()) {
  const d = new Date(new Date(value).getTime() + 8 * 3600000);
  const p = (n, width = 2) => String(n).padStart(width, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` +
    `.${p(d.getUTCMilliseconds(), 3)}+08:00`;
}

/**
 * 从环境变量读取配置。
 * FHBOSS_WECHAT_SHIPPING=0 可强制关闭上报（本地调试用），默认开启，
 * 但未配置 AppID/AppSecret 时依然自动降级为 skipped。
 */
export function wechatShippingConfigFromEnv() {
  return {
    appId: process.env.FHBOSS_WECHAT_APPID || '',
    secret: process.env.FHBOSS_WECHAT_APPSECRET || '',
    mchId: process.env.FHBOSS_WECHAT_MCHID || '',
    disabled: process.env.FHBOSS_WECHAT_SHIPPING === '0',
    msgJumpPath: process.env.FHBOSS_SHIPPING_JUMP_PATH || ''
  };
}

export function createWechatShipping(options = {}, fetcher = fetch) {
  const appId = options.appId || '';
  const secret = options.secret || '';
  const mchId = options.mchId || '';
  const configured = /^wx[a-zA-Z0-9]{16}$/.test(appId) && /^[a-zA-Z0-9]{32}$/.test(secret);
  const enabled = configured && options.disabled !== true;

  // access_token 与「快递接口」共用同一个 provider：同一 AppID 各自取 token 会互相顶掉，
  // 表现为两边持续 40001。共享后无论哪个模块先取，另一个直接复用。
  const ownToken = !options.tokenProvider;
  const token = options.tokenProvider || tokenProviderFor({ appId, secret }, fetcher);
  let courierCache = null;
  let msgPathSet = false;

  function status() {
    return {
      enabled,
      configured,
      appId,
      mchId: mchId ? mchId.replace(/^(\d{4})\d+(\d{4})$/, '$1****$2') : '',
      reason: enabled ? '' : options.disabled === true ? '已通过环境变量关闭发货信息上报' : '未配置小程序 AppID/AppSecret'
    };
  }

  function request(pathname, payload, { method = 'POST', token } = {}) {
    const url = new URL(pathname, API_ORIGIN);
    if (token) url.searchParams.set('access_token', token);
    return fetcher(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(10000),
      redirect: 'error'
    });
  }

  async function parse(response) {
    if (!response.ok) throw Object.assign(new Error('微信接口 HTTP ' + response.status), { status: 502, retryable: true });
    try { return await response.json(); } catch { throw Object.assign(new Error('微信接口返回非 JSON'), { status: 502, retryable: true }); }
  }

  async function accessToken(force = false) {
    if (!enabled) throw new Error('发货信息上报未启用');
    return token.get(force);
  }

  /** 统一调用：自动取 token，遇 40001/42001 刷新重试一次 */
  async function call(pathname, payload) {
    let token = await accessToken();
    let data = await parse(await request(pathname, payload, { token }));
    if ([40001, 42001, 40014].includes(Number(data.errcode))) {
      token = await accessToken(true);
      data = await parse(await request(pathname, payload, { token }));
    }
    return data;
  }

  /**
   * 小程序是否已开通「发货信息管理」服务。
   * 未开通就上传必然失败，管理端应先给出明确提示。
   */
  async function isTradeManaged() {
    if (!enabled) return { ok: false, skipped: true, reason: status().reason };
    const data = await call('/wxa/sec/order/is_trade_managed', { appid: appId });
    if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
    return { ok: true, managed: data.is_trade_managed === true || data.is_trade_managed === 1 };
  }

  /** 是否已完成「交易结算管理确认」（关联商户号都完成订单管理授权或解绑） */
  async function isTradeManagementConfirmed() {
    if (!enabled) return { ok: false, skipped: true, reason: status().reason };
    const data = await call('/wxa/sec/order/is_trade_management_confirmation_completed', { appid: appId });
    if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
    // 注意：微信实际返回字段名为 completed（早期文档写的是 is_trade_management_confirmation_completed）。
    // 两个键都兼容，否则会永远判成 false，误判为「结算确认未完成」。
    const flag = data.completed ?? data.is_trade_management_confirmation_completed;
    return { ok: true, confirmed: flag === true || flag === 1 || flag === 'true' };
  }

  /** 运力 ID 列表（管理端快递公司下拉用），带缓存与兜底 */
  async function deliveryCompanies({ refresh = false } = {}) {
    if (courierCache && !refresh) return courierCache;
    if (!enabled) { courierCache = { source: 'fallback', list: courierFallback }; return courierCache; }
    try {
      const data = await call('/cgi-bin/express/delivery/open_msg/get_delivery_list', {});
      if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
      const list = Array.isArray(data.delivery_list) ? data.delivery_list : [];
      if (!list.length) throw new Error('运力列表为空');
      const known = new Map(courierFallback.map(c => [c.id, c.name]));
      // 高频快递排前面，其余按微信返回顺序
      const ranked = list.map(c => ({ id: String(c.delivery_id || ''), name: String(c.delivery_name || '') }))
        .filter(c => c.id && c.name);
      ranked.sort((a, b) => (known.has(b.id) ? 1 : 0) - (known.has(a.id) ? 1 : 0));
      courierCache = { source: 'wechat', list: ranked };
    } catch {
      courierCache = { source: 'fallback', list: courierFallback };
    }
    return courierCache;
  }

  /** 把管理端可能填的中文名/编码统一解析成微信运力 ID */
  async function resolveCourier(value) {
    const raw = String(value || '').trim();
    if (!raw) return { id: '', name: '', known: false };
    const { list } = await deliveryCompanies();
    const byId = list.find(c => c.id.toUpperCase() === raw.toUpperCase());
    if (byId) return { id: byId.id, name: byId.name, known: true };
    const byName = list.find(c => c.name === raw) || list.find(c => c.name.includes(raw) || raw.includes(c.name));
    if (byName) return { id: byName.id, name: byName.name, known: true };
    return { id: raw, name: raw, known: false };
  }

  /**
   * 录入发货信息。
   * @param {object} input
   * @param {string} input.transactionId 支付单号（优先，最稳）
   * @param {string} [input.outTradeNo]  商户侧单号（无 transactionId 时用）
   * @param {string} [input.mchid]       商户号（配合 outTradeNo）
   * @param {number} input.logisticsType 1快递 2同城 3虚拟 4自提
   * @param {string} [input.trackingNo]
   * @param {string} [input.expressCompany] 运力 ID
   * @param {string} input.itemDesc      商品描述，≤120 字
   * @param {string} input.openid        支付者 openid
   * @param {string} [input.contact]     顺丰必填的联系方式（收件人或寄件人）
   * @param {string|Date} [input.uploadTime]
   */
  async function uploadShippingInfo(input) {
    if (!enabled) return { ok: false, skipped: true, reason: status().reason };
    const logisticsType = Number(input.logisticsType);
    if (!logisticsTypes || !logisticsTypeNames[logisticsType]) fail('物流类型不正确');

    let orderKey;
    if (input.transactionId) orderKey = { order_number_type: 2, transaction_id: String(input.transactionId) };
    else if (input.outTradeNo && (input.mchid || mchId)) orderKey = { order_number_type: 1, mchid: String(input.mchid || mchId), out_trade_no: String(input.outTradeNo) };
    else fail('缺少支付单号或商户单号，无法上传发货信息', 409);

    const itemDesc = String(input.itemDesc || '').trim().slice(0, 120);
    if (!itemDesc) fail('发货商品描述不能为空', 409);

    const shipping = { item_desc: itemDesc };
    if (logisticsType === 1) {
      if (!String(input.trackingNo || '').trim()) fail('快递发货必须填写运单号', 409);
      if (!String(input.expressCompany || '').trim()) fail('快递发货必须选择快递公司', 409);
      shipping.tracking_no = String(input.trackingNo).trim().slice(0, 128);
      shipping.express_company = String(input.expressCompany).trim().slice(0, 128);
      const contact = String(input.contact || '').trim();
      if (contact) shipping.contact = { consignor_contact: contact.slice(0, 1024) };
    }

    const payload = {
      order_key: orderKey,
      logistics_type: logisticsType,
      delivery_mode: 1,
      shipping_list: [shipping],
      upload_time: rfc3339(input.uploadTime || new Date()),
      payer: { openid: String(input.openid) }
    };
    const data = await call('/wxa/sec/order/upload_shipping_info', payload);
    if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
    return { ok: true, uploadTime: payload.upload_time, payload };
  }

  /** 查询渠道侧发货状态，用于校对本地状态 */
  async function getOrder({ transactionId, outTradeNo, mchid }) {
    if (!enabled) return { ok: false, skipped: true, reason: status().reason };
    let query;
    if (transactionId) query = { transaction_id: String(transactionId) };
    else if (outTradeNo) query = { merchant_id: String(mchid || mchId), merchant_trade_no: String(outTradeNo) };
    else fail('缺少查询订单所需的单号', 409);
    const data = await call('/wxa/sec/order/get_order', query);
    if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
    // 微信把订单放在 data.order 里，直接返回 data 会让调用方读到 undefined，
    // 表现为「微信侧查不到支付者 openid」—— 明明是被多套了一层。
    return { ok: true, order: data.order || data, raw: data };
  }

  /** 提醒用户确认收货（每个订单仅可调用一次，可加速资金解冻） */
  async function notifyConfirmReceive({ transactionId, receivedTime }) {
    if (!enabled) return { ok: false, skipped: true, reason: status().reason };
    const data = await call('/wxa/sec/order/notify_confirm_receive', {
      transaction_id: String(transactionId),
      received_time: rfc3339(receivedTime || new Date())
    });
    if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
    return { ok: true };
  }

  /** 设置发货/确认收货消息的跳转路径，只需成功一次 */
  async function setMsgJumpPath(path) {
    const target = String(path || options.msgJumpPath || '').trim();
    if (!enabled || !target || msgPathSet) return { ok: false, skipped: true };
    const data = await call('/wxa/sec/order/set_msg_jump_path', { path: target });
    if (data.errcode) throw new WechatShippingError(data.errcode, data.errmsg);
    msgPathSet = true;
    return { ok: true, path: target };
  }

  return {
    // 调用方（shipping-report.mjs）直接读 client.enabled 判断是否启用上报。
    // 早期只暴露了 status()，没有 enabled 属性，导致 !c.enabled 恒为真，
    // 所有订单都被判成「未配置 AppSecret」静默跳过 —— 微信侧永远停在待发货。
    enabled,
    configured,
    status,
    accessToken,
    isTradeManaged,
    isTradeManagementConfirmed,
    deliveryCompanies,
    resolveCourier,
    uploadShippingInfo,
    getOrder,
    notifyConfirmReceive,
    setMsgJumpPath,
    // 测试用：重置内部缓存
    _reset() { if (ownToken) token.reset(); courierCache = null; msgPathSet = false; }
  };
}
