/**
 * 微信小程序「物流服务 · 快递接口」服务端客户端
 *
 * 官方文档：https://developers.weixin.qq.com/miniprogram/dev/platform-capabilities/industry/express/business/introduction.html
 *
 * 它解决的是「发货」的另一半问题：发货信息上报（wechat-shipping.mjs）只告诉微信
 * 「这单发了、单号是多少」，运单本身还得有人去快递公司开。
 * 快递接口就是微信替商家向快递公司开单：传收发件人+货物，返回运单号和面单。
 *
 * 三个必须知道的约束：
 * 1. **顺丰散单必须传 expect_time**，否则不会有人上门揽件（官方原文）。
 * 2. biz_id 是快递客户编码；没和网点签约时用散单编码（顺丰 SF_CASH、德邦 DB_CASH），
 *    列表接口的 cash_biz_id 会直接给出来，不要靠猜。
 * 3. 面单打印：order/get 返回 print_html（BASE64 的 HTML），可以直接在浏览器里
 *    按 100×150 打印；格式兼容性要实测，兼容不了就退回快递管家/顺丰网点打印。
 */
import { tokenProviderFor } from './wechat-token.mjs';

const API_ORIGIN = 'https://api.weixin.qq.com';

/** 微信错误码 → 运营能看懂的处置建议 */
const errcodeHints = {
  '-1': '微信服务繁忙，稍后重试',
  '40001': 'access_token 失效（AppSecret 可能配错），请检查配置',
  '40003': 'openid 不合法：该会员的微信身份与当前小程序不匹配',
  '47001': '参数格式错误，请检查收发件人和货物信息',
  '9300501': '快递公司拒绝开单，请看下方快递侧原因',
  '9300502': '快递公司系统异常，稍后重试',
  '9300503': '快递公司 ID 不存在，请从列表重新选择',
  '9300510': '服务类型不存在，请重新选择快递产品',
  '9300525': '该快递账号未绑定：需在小程序后台「物流助手」绑定，或改用散单',
  '9300526': '参数超长：地址、备注或商品名过长',
  '9300531': '快递客户编码无效或密码错误',
  '9300534': 'openid 与小程序不匹配，无法发送物流通知',
  '9300535': '商品信息不完整：商品名、图片或数量为空',
  '9300536': 'add_source=2 时小程序 AppID 无效'
};

/** 快递侧（delivery_resultcode）常见原因 */
const deliveryHints = {
  '10002': '快递客户密码不正确',
  '10003': '该运单号已存在',
  '10009': '收件地址超出派送范围',
  '11000': '该地区暂不揽收'
};

export function describeExpressErrcode(errcode, deliveryResultCode, deliveryResultMsg) {
  const hint = errcodeHints[String(errcode ?? '')] || '微信快递接口返回错误（errcode=' + String(errcode) + '）';
  if (errcode === 9300501 || deliveryResultCode) {
    const side = deliveryHints[String(deliveryResultCode ?? '')] || deliveryResultMsg || '';
    if (side) return hint + '：' + side;
  }
  return hint;
}

export class WechatExpressError extends Error {
  constructor(errcode, errmsg, extra = {}) {
    super(describeExpressErrcode(errcode, extra.deliveryResultCode, extra.deliveryResultMsg));
    this.name = 'WechatExpressError';
    this.errcode = Number(errcode);
    this.deliveryResultCode = Number(extra.deliveryResultCode) || 0;
    this.deliveryResultMsg = extra.deliveryResultMsg || '';
    // token 过期、系统繁忙可重试；参数/账号类错误重试无用
    this.retryable = [-1, 40001, 42001, 9300502].includes(this.errcode);
  }
}

export function wechatExpressConfigFromEnv() {
  return {
    appId: process.env.FHBOSS_WECHAT_APPID || '',
    secret: process.env.FHBOSS_WECHAT_APPSECRET || '',
    disabled: process.env.FHBOSS_WECHAT_EXPRESS === '0',
    // 未绑定账号时的默认散单编码；留空则由列表接口的 cash_biz_id 决定
    defaultBizId: process.env.FHBOSS_EXPRESS_BIZ_ID || '',
    defaultDeliveryId: process.env.FHBOSS_EXPRESS_DELIVERY_ID || 'SF'
  };
}

export function createWechatExpress(options = {}, fetcher = fetch) {
  const appId = options.appId || '';
  const secret = options.secret || '';
  const configured = /^wx[a-zA-Z0-9]{16}$/.test(appId) && /^[a-zA-Z0-9]{32}$/.test(secret);
  const enabled = configured && options.disabled !== true;
  const token = options.tokenProvider || tokenProviderFor({ appId, secret }, fetcher);

  let courierCache = null;
  let accountCache = null;

  function status() {
    return {
      enabled,
      configured,
      appId,
      defaultDeliveryId: options.defaultDeliveryId || 'SF',
      defaultBizId: options.defaultBizId || '',
      reason: enabled ? '' : options.disabled === true ? '已通过环境变量关闭快递接口' : '未配置小程序 AppID/AppSecret'
    };
  }

  function request(pathname, payload, { method = 'POST', token: value } = {}) {
    const url = new URL(pathname, API_ORIGIN);
    if (value) url.searchParams.set('access_token', value);
    return fetcher(url.toString(), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(12000),
      redirect: 'error'
    });
  }

  async function parse(response) {
    if (!response.ok) throw Object.assign(new Error('微信快递接口 HTTP ' + response.status), { status: 502, retryable: true });
    try { return await response.json(); } catch { throw Object.assign(new Error('微信快递接口返回非 JSON'), { status: 502, retryable: true }); }
  }

  /** 统一调用：自动取 token，遇 token 失效刷新重试一次 */
  async function call(pathname, payload, { method = 'POST' } = {}) {
    if (!enabled) throw Object.assign(new Error('快递接口未启用'), { status: 409 });
    let data = await parse(await request(pathname, payload, { method, token: await token.get() }));
    if ([40001, 42001, 40014].includes(Number(data.errcode))) {
      data = await parse(await request(pathname, payload, { method, token: await token.get(true) }));
    }
    if (data.errcode) throw new WechatExpressError(data.errcode, data.errmsg, {
      deliveryResultCode: data.delivery_resultcode, deliveryResultMsg: data.delivery_resultmsg
    });
    return data;
  }

  /** 支持的快递公司（含是否支持散单、散单编码、可选服务类型） */
  async function deliveryCompanies({ refresh = false } = {}) {
    if (courierCache && !refresh) return courierCache;
    const data = await call('/cgi-bin/express/business/delivery/getall', null, { method: 'GET' });
    const list = (Array.isArray(data.data) ? data.data : []).map(row => ({
      id: String(row.delivery_id || ''),
      name: String(row.delivery_name || ''),
      canUseCash: Number(row.can_use_cash) === 1,
      cashBizId: String(row.cash_biz_id || ''),
      services: (Array.isArray(row.service_type) ? row.service_type : []).map(s => ({
        type: Number(s.service_type), name: String(s.service_name || '')
      }))
    })).filter(row => row.id && row.name);
    courierCache = { ok: true, list };
    return courierCache;
  }

  /** 已绑定的快递账号（含面单余额）。未绑定时返回空列表，散单仍可用。 */
  async function accounts({ refresh = false } = {}) {
    if (accountCache && !refresh) return accountCache;
    const data = await call('/cgi-bin/express/business/account/getall', null, { method: 'GET' });
    const list = (Array.isArray(data.list) ? data.list : []).map(row => ({
      deliveryId: String(row.delivery_id || ''),
      bizId: String(row.biz_id || ''),
      alias: String(row.alias || ''),
      status: Number(row.status_code) || 0,
      statusText: Number(row.status_code) === 0 ? '正常' : '审核/绑定异常',
      quota: Number(row.quota_num) || 0,
      wrongMsg: String(row.remark_wrong_msg || ''),
      services: (Array.isArray(row.service_type) ? row.service_type : []).map(s => ({
        type: Number(s.service_type), name: String(s.service_name || '')
      }))
    })).filter(row => row.deliveryId && row.bizId);
    accountCache = { ok: true, list };
    return accountCache;
  }

  /** 生成运单：返回 waybill_id（运单号）与快递侧附加信息 */
  async function createWaybill(payload) {
    const data = await call('/cgi-bin/express/business/order/add', payload);
    if (!data.waybill_id) throw Object.assign(new Error('快递公司未返回运单号'), { status: 502, retryable: true });
    return {
      ok: true,
      orderId: String(data.order_id || payload.order_id || ''),
      waybillId: String(data.waybill_id),
      waybillData: Array.isArray(data.waybill_data) ? data.waybill_data : []
    };
  }

  /** 获取运单数据；print_html 是面单 HTML 的 BASE64，可直接用于打印 */
  async function getWaybill({ orderId, deliveryId, waybillId, openid, printType = 1 }) {
    const data = await call('/cgi-bin/express/business/order/get', {
      order_id: String(orderId), delivery_id: String(deliveryId),
      ...(waybillId ? { waybill_id: String(waybillId) } : {}),
      ...(openid ? { openid: String(openid) } : {}),
      print_type: Number(printType) === 0 ? 0 : 1
    });
    const html = data.print_html ? Buffer.from(String(data.print_html), 'base64').toString('utf8') : '';
    return { ok: true, html, waybillId: String(data.waybill_id || ''), orderStatus: Number(data.order_status) || 0 };
  }

  /** 查询轨迹，节点按时间正序返回 */
  async function queryPath({ deliveryId, waybillId, openid }) {
    const data = await call('/cgi-bin/express/business/path/get', {
      delivery_id: String(deliveryId), waybill_id: String(waybillId),
      ...(openid ? { openid: String(openid) } : {})
    });
    const list = (Array.isArray(data.path_item_list) ? data.path_item_list : []).map(item => ({
      at: Number(item.action_time) || 0,
      type: Number(item.action_type) || 0,
      msg: String(item.action_msg || '')
    })).sort((a, b) => a.at - b.at);
    return { ok: true, list, count: Number(data.path_item_num) || list.length, waybillId: String(data.waybill_id || waybillId) };
  }

  /** 取消运单（作废后不可恢复，需重新取号） */
  async function cancelWaybill({ orderId, deliveryId, waybillId, openid }) {
    await call('/cgi-bin/express/business/order/cancel', {
      order_id: String(orderId), delivery_id: String(deliveryId), waybill_id: String(waybillId),
      ...(openid ? { openid: String(openid) } : {})
    });
    return { ok: true };
  }

  return {
    status,
    deliveryCompanies,
    accounts,
    createWaybill,
    getWaybill,
    queryPath,
    cancelWaybill,
    _reset() { courierCache = null; accountCache = null; }
  };
}

/**
 * 中立运单上下文 → 微信下单报文。
 * 业务层只负责把订单拆成 ctx（收发件人、货物、商品），各家 provider 自己翻译成自己的字段，
 * 这样换通道时不用碰业务判断。
 */
export function wechatWaybillPayload(ctx) {
  const items = ctx.items || [];
  const payload = {
    add_source: ctx.openid ? 0 : 2,
    ...(ctx.openid ? { openid: ctx.openid } : { wx_appid: ctx.wxAppId }),
    order_id: ctx.orderId,
    delivery_id: ctx.company.id,
    biz_id: ctx.bizId,
    custom_remark: ctx.remark || undefined,
    sender: {
      name: ctx.sender.name, mobile: ctx.sender.mobile,
      province: ctx.sender.province, city: ctx.sender.city, area: ctx.sender.area,
      address: ctx.sender.address, country: '中国'
    },
    receiver: {
      name: ctx.receiver.name, mobile: ctx.receiver.mobile,
      province: ctx.receiver.province, city: ctx.receiver.city, area: ctx.receiver.area,
      address: ctx.receiver.address, country: '中国'
    },
    cargo: {
      count: ctx.cargo.count || 1,
      weight: ctx.cargo.weight,
      space_x: ctx.cargo.spaceX,
      space_y: ctx.cargo.spaceY,
      space_z: ctx.cargo.spaceZ,
      detail_list: items.map(item => ({ name: String(item.name).slice(0, 60), count: Number(item.count) || 1 }))
    },
    shop: {
      wxa_path: ctx.shopPath || 'pages/orders/index?from=waybill',
      detail_list: items.slice(0, 10).map(item => ({
        goods_name: String(item.name).slice(0, 60),
        goods_img_url: item.image,
        goods_desc: String(item.skuName || '') || '默认规格'
      }))
    },
    insured: { use_insured: 0, insured_value: 0 },
    service: { service_type: ctx.service?.type ?? 0, service_name: ctx.service?.name || '标准快递' },
    expect_time: ctx.expectTime
  };
  if (!payload.shop.detail_list.length) {
    throw Object.assign(new Error('订单里没有可用的商品信息，无法取号'), { status: 409 });
  }
  // 缺图会报 9300535，这里提前说清楚（微信要求商品图是绝对地址）
  if (payload.shop.detail_list.some(item => !item.goods_img_url)) {
    throw Object.assign(new Error('商品图片缺少公网地址：请配置 FHBOSS_PUBLIC_ORIGIN，或改用快递管家打单'), { status: 409 });
  }
  if (payload.custom_remark === undefined) delete payload.custom_remark;
  return payload;
}

/** 轨迹节点类型 → 展示文案（官方 action_type 取值） */
export const pathTypeNames = {
  100001: '已揽收', 100002: '揽收失败', 100003: '快递员已分配',
  200001: '运输中', 300002: '派送中', 300003: '已签收', 300004: '签收失败',
  400001: '订单已取消', 400002: '订单滞留'
};

/** 轨迹节点是否属于「异常」阶段，用于前端标红 */
export function pathTypeTone(type) {
  if ([100002, 300004, 400001, 400002].includes(type)) return 'bad';
  if (type === 300003) return 'done';
  if (type === 100001 || type === 300002) return 'active';
  return 'normal';
}
