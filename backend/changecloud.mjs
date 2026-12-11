/**
 * 全境供应链云（深圳全境）分销商开放接口客户端
 *
 * 我方角色是「分销商」：采购对方货盘、自行定价卖给会员。因此只用
 * 「公共接口 + 分销商接口」，供应商那 25 个接口与本模块无关。
 *
 * 三条硬约束（来自官方文档 + 实测）：
 *   1) 请求头五字段：appKey / timeStamp / randomNumber / version / sign，
 *      timeStamp 与服务器相差 ≤5 秒，否则 512009；
 *   2) 业务参数一律包在一个专属 DTO 里（接口间键名不同，见 api 表），
 *      不是平铺在 body 顶层；
 *   3) 出口 IP 必须报白名单（我方 43.142.73.149），否则 512007。
 *
 * sign 算法：header 四字段（不含 sign）+ body 业务字段，去掉空值，
 * 按参数名 ASCII 升序拼成 `k=v&`，末尾直接接 appSecret（无分隔符），
 * 再做 UTF-8 md5 小写。官方给定测试向量见 tests/changecloud.test.mjs。
 */
import { createHash } from 'node:crypto';

export const CHANGE_CLOUD_VERSION = '1.0';
export const DEFAULT_BASE_URL = 'https://sce-opz.changecloud.cn';

/**
 * 接口清单。wrap 是文档里给业务参数起的「DTO 名」，**只作为口径备注**，不要拿去包 body：
 * 2026-12-02 实测（见 scripts/changecloud-check.mjs）——包成 {categoryDTO:{id:0}} 一律
 * 512008 sign 校验失败；把业务字段平铺成 {id:0} 才返回 200。
 * 也就是说文档里的 DTO 名是后端 Java 的入参类型名，不是 JSON 的键。
 */
export const api = {
  getRegionByCode: { path: '/scce/pbc/pbc/region/getRegionByCodeOpen', wrap: 'regionQueryDTO', desc: '省市区（不传 code 取一级，逐级下钻）' },
  getCategorys: { path: '/scce/cmc/cmc/spu/open/getCategorys', wrap: 'categoryDTO', desc: '分类（id=0 取一级）' },
  getBrands: { path: '/scce/cmc/cmc/spu/open/getBrands', wrap: 'dto', desc: '品牌分页' },
  getSpuIdList: { path: '/scce/cmc/cmc/spu/open/getSpuIdList', wrap: 'spuPageQueryDTO', desc: '在售 SPU ID 列表' },
  getSpuBySpuIds: { path: '/scce/cmc/cmc/spu/open/getSpuBySpuIds', wrap: 'openSpuInfoQueryDTO', desc: '批量 SPU 详情（≤500）' },
  listSkuBySpuId: { path: '/scce/cmc/cmc/spu/open/listSkuBySpuId', wrap: 'openSkuInfoBySpuIdDTO', desc: '单个 SPU 的 SKU 全量' },
  findSkuSalePrice: { path: '/scce/cmc/cmc/spu/open/goods/findSkuSalePrice', wrap: 'dto', desc: '批量售价（≤200）' },
  findSkuStock: { path: '/scce/cmc/cmc/spu/open/findSkuStock', wrap: 'openFindSkuStockDTO', desc: '批量库存' },
  getShipTemplateBySpuId: { path: '/scce/cmc/logistics/open/getShipTemplateBySpuId', wrap: 'paramDTO', desc: '运费模板（包邮/限区）' },
  calculateFreight: { path: '/scce/cmc/cmc/freight/calculate', wrap: 'freightCalculateDTO', desc: '运费计算（只认 cityId）' },
  checkSkuStock: { path: '/scce/cmc/cmc/spu/open/checkSkuStock', wrap: 'stockQueryDTO', desc: '下单前校验（库存+可售范围）' },
  submitOrder: { path: '/scce/ctc/ctc/reseller/order/submitOrder', wrap: 'dto', desc: '创建订单（扣预付款）' },
  updateOrderReceiveAddress: { path: '/scce/ctc/ctc/reseller/order/updateOrderReceiveAddress', wrap: 'dto', desc: '改收货地址（未发货仅一次）' },
  getOrderDetailList: { path: '/scce/ctc/openApi/reseller/order/getOrderDetailList', wrap: 'dto', desc: '按外部单号查订单' },
  getOrderDetail: { path: '/scce/ctc/ctc/reseller/order/getOrderDetail', wrap: 'dto', desc: '订单详情（含物流）' },
  getOrderExpress: { path: '/scce/ctc/ctc/tOrderExpress/getOrderExpressListByOs', wrap: 'dto', desc: '物流轨迹' },
  confirmReceive: { path: '/scce/ctc/ctc/reseller/order/confirmReceive', wrap: 'dto', desc: '确认收货' },
  applyRefund: { path: '/scce/ctc/ctc/reseller/orderReturnGoods/applyRefund', wrap: 'dto', desc: '售后申请' },
  sendReturnGoods: { path: '/scce/ctc/ctc/reseller/orderReturnGoods/sendReturnGoods', wrap: 'dto', desc: '回寄退货物流' },
  receiptRefund: { path: '/scce/ctc/ctc/reseller/orderReturnGoods/receiptRefund', wrap: 'dto', desc: '换货收货' },
  cancelRefund: { path: '/scce/ctc/ctc/reseller/orderReturnGoods/cancelRefund', wrap: 'dto', desc: '取消售后' },
  refundDetail: { path: '/scce/ctc/ctc/reseller/orderReturnGoods/detail', wrap: 'dto', desc: '售后详情（可退金额/退货地址）' },
  listMessages: { path: '/scce/opm/opm/messagePool/list/page', wrap: 'messagePoolLogQto', desc: '消息池（上限 1000 条）' },
  removeMessages: { path: '/scce/opm/opm/messagePool/removeMessagePoolByParam', wrap: 'messagePoolDeleteQTO', desc: '删消息（不删则不再推新）' }
};

/** 订单状态口径 */
export const orderStatusText = {
  10: '已提交待付款',
  20: '已付款待发货',
  30: '已发货待收货',
  40: '确认收货交易成功',
  50: '已取消',
  60: '已取消',
  70: '已关闭',
  80: '已关闭',
  90: '已关闭',
  100: '已关闭'
};

/**
 * 消息枚举。我方真正要消费的只有 4 个：
 *   1/20 订单状态、2/21 发货（带物流单号）、3 售后状态、12 价格变更。
 */
export const messageEnumText = {
  1: '订单状态变更',
  2: '订单发货',
  3: '售后状态变更',
  4: '商品信息/状态变更',
  5: '商品删除',
  6: 'SKU 删除',
  7: 'SKU 变更',
  8: '选品库商品删除',
  9: '选品库商品添加',
  10: '添加选品库商品',
  11: '删除选品库商品',
  12: '选品库商品价格变更',
  20: '创建订单/支付成功',
  21: '修改发货信息'
};

/** 高频错误码的人话翻译，日志里直接带上，省得每次翻文档 */
export const errorHints = {
  512003: '请求头参数缺失',
  512004: 'appKey 不存在或应用未过审',
  512007: '调用 IP 不在白名单',
  512008: 'sign 校验失败',
  512009: '时间戳超限（与服务器相差 >5s）',
  512014: '未订购 API 服务',
  512015: '合同已到期',
  507033: '1 分钟内重复提交',
  507080: '收货地址不在配送范围',
  507086: '该 SKU 暂无报价',
  507090: '预付款扣减失败（余额不足）',
  515024: '未购买选品库',
  513: '参数反序列化失败（多为字段类型不对，如该传逗号串却传了数组）',
  300000: 'spuId 超过 500 个',
  300002: 'skuId 超过 200 个'
};

export class ChangeCloudError extends Error {
  constructor(message, { code = '', status = 0, path = '', hint = '', raw = null } = {}) {
    super(message);
    this.name = 'ChangeCloudError';
    this.code = code;
    this.status = status;
    this.path = path;
    this.hint = hint;
    this.raw = raw;
  }
}

/** 从环境变量读配置；不落库、不进代码库，secret 只在服务器环境里 */
export function changeCloudConfig(env = process.env) {
  return {
    appKey: String(env.FHBOSS_CHANGECLOUD_APPKEY || '').trim(),
    appSecret: String(env.FHBOSS_CHANGECLOUD_APPSECRET || '').trim(),
    baseUrl: String(env.FHBOSS_CHANGECLOUD_BASE || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    timeoutMs: Number(env.FHBOSS_CHANGECLOUD_TIMEOUT_MS) || 15000,
    disabled: env.FHBOSS_CHANGECLOUD === '0'
  };
}

const isBlank = value => value === undefined || value === null || value === '';

/**
 * 嵌套对象/数组的序列化顺序 = **平台 DTO 的字段声明顺序**。
 *
 * 这是 2026-12-02 实测出来的坑：运费的 spuInfoList 元素按 {spuId, quantity}
 * 序列化去签名必然 512008，换成 {quantity, spuId}（即文档里 DTO 的声明顺序）立刻 200。
 * 平台是把 body 反序列化成 DTO 后再重新序列化算 sign，所以我们这边的字段顺序必须跟它一致。
 *
 * 键 = 接口名（api 表的键），值 = { 数组字段名: 元素字段顺序 }。
 * 未列出的字段按原顺序追加在后面，不影响已有顺序的接口。
 */
export const fieldOrder = {
  calculateFreight: { spuInfoList: ['quantity', 'spuId'] },
  checkSkuStock: { itemDTOList: ['skuId', 'skuNum'] },
  submitOrder: { goodsList: ['goodsQty', 'skuId'] },
  applyRefund: { goodsList: ['goodsQuantity', 'goodsSpecId', 'refundAmount'] }
};

/** 按给定字段顺序输出 JSON；递归处理数组元素 */
export function stableJson(value, orderKeys = null) {
  if (Array.isArray(value)) return '[' + value.map(item => stableJson(item, orderKeys)).join(',') + ']';
  if (value && typeof value === 'object') {
    const listed = orderKeys ? orderKeys.filter(key => key in value) : [];
    const rest = Object.keys(value).filter(key => !listed.includes(key));
    const keys = [...listed, ...rest];
    return '{' + keys.map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * 参数值参与签名时的字符串化：对象/数组按 DTO 字段顺序序列化，
 * 标量直接 String（保持与官方样例一致）。
 */
function signValue(value, orderKeys) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return stableJson(value, orderKeys);
  return String(value);
}

/** 按 ASCII 升序拼 `k=v&` + appSecret，md5 小写；orderMap 用于嵌套结构的字段顺序 */
export function signFields(fields, appSecret, orderMap = null) {
  const keys = Object.keys(fields)
    .filter(key => key !== 'sign' && !isBlank(fields[key]))
    .sort();
  const raw = keys.map(key => `${key}=${signValue(fields[key], orderMap?.[key])}&`).join('') + appSecret;
  return createHash('md5').update(raw, 'utf8').digest('hex');
}

/**
 * 计算一次请求的签名。
 * signMode 决定「哪些字段参与签名」：
 *   'unwrap' —— header + 业务字段平铺（**实测可用**，也是默认值）
 *   'header' —— 只签 header 四字段
 *   'wrap'   —— header + DTO 名=JSON 串（实测返回 513，留作对照）
 * 三种模式留着是有意为之：对方若改规则，改配置即可切换，不用改代码。
 */
export function buildSignature({ header, payload, wrap, appSecret, signMode = 'unwrap', orderMap = null }) {
  if (signMode === 'header') return signFields(header, appSecret);
  if (signMode === 'wrap') return signFields({ ...header, [wrap]: payload }, appSecret);
  return signFields({ ...header, ...payload }, appSecret, orderMap);
}

const randomNumber = () => String(Math.floor(Math.random() * 9e14) + 1e14);

export function createChangeCloud(config = changeCloudConfig(), { fetcher = fetch, now = Date.now, signMode = config.signMode || 'unwrap', wrapBody = false } = {}) {
  const { appKey, appSecret, baseUrl, timeoutMs, disabled } = config;

  function assertReady() {
    if (disabled) throw new ChangeCloudError('全境云接口已禁用（FHBOSS_CHANGECLOUD=0）', { code: 'DISABLED' });
    if (!appKey || !appSecret) throw new ChangeCloudError('未配置 appKey / appSecret', { code: 'NOT_CONFIGURED' });
  }

  /**
   * 统一请求入口。返回解包后的 data；失败一律抛 ChangeCloudError，
   * 让上层能按 code 分流（例如 507090 提示充值、507033 不要重试）。
   *
   * wrapBody 默认 false：业务字段平铺进 body。这是实测结论，不是省略——
   * 包成 DTO 会让平台算出的 sign 对不上（512008）。
   */
  async function request(path, payload = {}, { wrap = null, wrapBody: wrapThis = wrapBody, orderMap = null } = {}) {
    assertReady();
    const header = { appKey, timeStamp: String(now()), randomNumber: randomNumber(), version: CHANGE_CLOUD_VERSION };
    const sign = buildSignature({ header, payload, wrap, appSecret, signMode, orderMap });
    const body = wrapThis && wrap ? { [wrap]: payload } : payload;

    let response;
    try {
      response = await fetcher(baseUrl + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', ...header, sign },
        body: JSON.stringify(body),
        signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
      });
    } catch (error) {
      // 网络层失败：可能是请求已到达对方但响应丢失，下单类接口不能盲目重试
      throw new ChangeCloudError(`请求全境云失败：${error?.message || error}`, { code: 'NETWORK_ERROR', path });
    }

    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }

    if (!parsed) {
      throw new ChangeCloudError(`全境云返回非 JSON（HTTP ${response.status}）`, { code: 'BAD_RESPONSE', status: response.status, path, raw: text.slice(0, 300) });
    }

    const code = Number(parsed.status ?? parsed.code ?? 0);
    const success = parsed.success !== false && (response.ok || code === 200);
    if (!success) {
      const hint = errorHints[code] || '';
      throw new ChangeCloudError(parsed.msg || hint || `全境云接口失败（HTTP ${response.status}）`, { code, status: response.status, path, hint, raw: parsed });
    }
    return { data: parsed.data, msg: parsed.msg || '', status: code, raw: parsed };
  }

  /** 按接口名调用，自动带上签名所需的嵌套字段顺序 */
  async function call(name, payload = {}) {
    const entry = api[name];
    if (!entry) throw new ChangeCloudError(`未知接口：${name}`, { code: 'UNKNOWN_API' });
    return request(entry.path, payload, { wrap: entry.wrap, orderMap: fieldOrder[name] || null });
  }

  return {
    config: { ...config, signMode },
    call,
    request,

    // ---- 基础数据 ----
    getRegionByCode: regionCode => call('getRegionByCode', { regionCode }),
    getCategorys: (id = 0) => call('getCategorys', { id }),
    getBrands: ({ pageIndex = 1, pageSize = 50, brandId = '', sort = '' } = {}) => call('getBrands', { pageIndex, pageSize, brandId, sort }),

    // ---- 商品与价格库存 ----
    /**
     * 实测口径（2026-12-02，宁可写在这里也不要靠猜）：
     *   - spuId / skuId 是雪花 ID，**必须按字符串传**，转数字会丢精度（300007 skuId错误）；
     *   - calculateFreight 的 cityId 是区域表里的 **id**（如台州 1336942937914523660），不是 regionCode；
     *   - checkSkuStock 的 areaRegionCode 是 **三级或四级 regionCode**（如临海 331082），传二级会被 100114 拒；
     *   - 下单 submitOrder 的 shipAreaCode 是「省ID,市ID,区ID,镇ID」，同样是 id 不是 code。
     */
    getSpuIdList: ({ pageIndex = 1, pageSize = 500, status = 1, brandId = '', firstCategoryId = '', secondCategoryId = '', thirdCategoryId = '' } = {}) => call('getSpuIdList', { pageIndex, pageSize, status, brandId, firstCategoryId, secondCategoryId, thirdCategoryId }),
    getSpuBySpuIds: spuIdList => call('getSpuBySpuIds', { spuIdList: [].concat(spuIdList) }),
    listSkuBySpuId: spuId => call('listSkuBySpuId', { spuId }),
    /**
   * 批量售价。注意 skuIds 是**逗号分隔的字符串**，不是数组——
   * 传数组会被后端反序列化拒绝（513 Cannot deserialize ... out of START_ARRAY token）。
   */
    findSkuSalePrice: skuIds => call('findSkuSalePrice', { skuIds: [].concat(skuIds).join(',') }),
    findSkuStock: skuIdList => call('findSkuStock', { skuIdList: [].concat(skuIdList) }),
    getShipTemplateBySpuId: spuId => call('getShipTemplateBySpuId', { spuId }),
    calculateFreight: ({ spuInfoList, cityId }) => call('calculateFreight', { spuInfoList, cityId }),
    checkSkuStock: ({ itemDTOList, areaRegionCode }) => call('checkSkuStock', { itemDTOList, areaRegionCode }),

    // ---- 订单 ----
    /**
     * 创建订单。outOrderSn 是我方幂等键，必须一单一号；
     * 同一参数 1 分钟内重复提交会返回 507033，此时应去查单而不是重下。
     */
    submitOrder: ({ goodsList, outOrderSn, shipName, shipAddress, shipMobile, shipAreaCode, buyerName = '', shipPhone = '', buyerMemo = '', invoiceType = '0' }) => call('submitOrder', {
      orderSource: 1,
      goodsList,
      outOrderSn,
      shipName,
      shipAddress,
      shipMobile,
      shipAreaCode,
      buyerName,
      shipPhone,
      buyerMemo,
      invoiceType
    }),
    updateOrderReceiveAddress: ({ orderSn, shipName, shipAddress, shipMobile, shipAreaCode, shipZipCode = '' }) => call('updateOrderReceiveAddress', { orderSn, shipName, shipAddress, shipMobile, shipAreaCode, shipZipCode }),
    getOrderDetailList: thirdOrderSn => call('getOrderDetailList', { thirdOrderSn }),
    getOrderDetail: orderSn => call('getOrderDetail', { orderSn }),
    getOrderExpress: ({ deliverySn, orderSn }) => call('getOrderExpress', { deliverySn, orderSn }),
    confirmReceive: ({ orderSn, operator }) => call('confirmReceive', { orderSn, operator }),

    // ---- 售后 ----
    /**
     * 售后申请。returnType：1 仅退款（待发货）、2 退货退款、3 换货、4/5 其他；
     * goodsSpecId 是对方 SKU 维度，refundAmount 以元为单位。
     */
    applyRefund: ({ orderSn, returnType, reason, refundReasonId, goodsList, memo = '', pictureurlList = [] }) => call('applyRefund', { orderSn, returnType, reason, refundReasonId, goodsList, memo, pictureurlList }),
    sendReturnGoods: ({ returnSn, deliverySn, deliveryCorpName, deliveryCorpSn = '' }) => call('sendReturnGoods', { returnSn, deliverySn, deliveryCorpName, deliveryCorpSn }),
    receiptRefund: returnSn => call('receiptRefund', { returnSn }),
    cancelRefund: returnSn => call('cancelRefund', { returnSn }),
    refundDetail: returnSn => call('refundDetail', { returnSn }),

    // ---- 消息池 ----
    /** 拉了必须删，否则满 1000 条后收不到新消息 */
    listMessages: ({ enumNum = '', content = '' } = {}) => call('listMessages', { enumNum, content }),
    removeMessages: id => call('removeMessages', { id: [].concat(id) })
  };
}

/**
 * 校验回调来源。
 *
 * 平台在「我的应用」里配置了订阅回调地址，但文档没有公开回调的签名规则，
 * 所以这里按与请求一致的算法尝试验签，验不过**不阻断**：
 * 回调只当「有新消息」的触发器，真正的数据和金额一律回头查接口，
 * 这样即使验签口径不同，也不会因为一条伪造回调把账写坏。
 */
export function verifyCallback(headers, rawBody, appSecret) {
  // 实测（2026-12-02 首笔实单）：平台推送的签名**放在 body 里**，不是 header。
  // 报文形如 {appKey, content, createTime, enumNum, messageId, sign}，
  // 没有 timeStamp/randomNumber/version，所以两种位置都要找。
  let body = {};
  try { body = JSON.parse(rawBody || '{}'); } catch { return { verified: false, reason: 'bad-json' }; }
  const get = name => headers?.[name] ?? headers?.[name.toLowerCase()] ?? body?.[name];
  const appKey = get('appKey');
  const timeStamp = get('timeStamp');
  const randomNumber = get('randomNumber');
  const version = get('version');
  const sign = get('sign');
  if (!sign) return { verified: false, reason: 'missing-signature' };

  const header = { appKey: appKey || '', timeStamp: timeStamp || '', randomNumber: randomNumber || '', version: version || '' };
  // body 里除 sign 之外的字段，值是原文（content 本身是 JSON 字符串，不展开）
  const bodyFields = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'sign'));
  const candidates = [
    signFields({ ...header, ...bodyFields }, appSecret),
    signFields({ ...header, ...body }, appSecret),
    signFields(bodyFields, appSecret),
    signFields({ ...header, body }, appSecret),
    signFields(header, appSecret)
  ];
  const verified = candidates.includes(String(sign).toLowerCase());
  return { verified, reason: verified ? '' : 'sign-mismatch' };
}
