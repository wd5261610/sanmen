/**
 * 全境云代发：付款后自动向供应链下单、把物流单号回传成我们的发货。
 *
 * 设计原则（都是踩过的坑换来的）：
 *
 * 1. **绝不在支付事务里调外部接口**。微信/随行付回调里 `store.transaction` 持有写锁，
 *    中间夹一次 15 秒超时的 HTTP，等于让所有下单请求排队；接口失败还会把已收的钱回滚掉。
 *    所以支付落账只做一件事——把订单标记为「待代发」，真正下单放在事务外异步跑。
 *
 * 2. **代发失败不改订单状态**。钱已经收了，订单仍然是「待发货 + 需人工处理」，
 *    后台看得到错误码和原因，人可以去对方后台手动下单。把订单改回待支付才是灾难。
 *
 * 3. **幂等靠 outOrderSn = 我们的订单号**。对方对同一 outOrderSn 有 1 分钟幂等（507033），
 *    重试安全；本地再用 `supplierOrder.orderSn` 拦住重复提交。
 *
 * 4. **起售数量**。对方 SKU 有 buyStartQty（测试品是 2），我们平台没有「最小购买量」概念。
 *    买家买 1 件时按起售量下单，多出的成本自己吃——但记在 `topUp` 里，报表能看见这笔亏。
 */
import { createChangeCloud, changeCloudConfig, ChangeCloudError } from './changecloud.mjs';
import { orderAction } from './domain.mjs';

const CACHE_KEY = 'supplierRegions';
const SUBMIT_RETRY_LIMIT = 8;
const CLAIM_TTL_MS = 3 * 60 * 1000;
const SYSTEM_ACTOR = Object.freeze({ role: 'admin', subject: 'changecloud-auto' });

const nowIso = () => new Date().toISOString();

/** 这件商品是不是供应链代发（有映射才算） */
export function supplierProductMap(store, productId) {
  if (!productId) return null;
  return store.get('supplierProducts', String(productId));
}

/**
 * 订单行 → 对方 SKU。
 *
 * 一个商品挂多个规格时（同款不同颜色/尺寸），对方每个规格是一支独立 SKU，
 * 映射里用 skuMap 记「我们的规格 ID → 对方 SKU」。
 * 没有这层映射就只能按第一条 SKU 下单，买家选了土豪金却发万事如意 —— 发错色是纯售后成本。
 */
export function remoteSkuId(map, item) {
  if (!map) return '';
  const key = item?.skuId ? String(item.skuId) : '';
  const mapped = key && map.skuMap ? map.skuMap[key] : '';
  return String(mapped || map.skuId);
}

/** 订单里所有需要代发的行 */
export function supplierLines(store, order) {
  const rows = [];
  for (const item of order?.items || []) {
    const map = supplierProductMap(store, item.productId);
    if (map) rows.push({ item, map });
  }
  return rows;
}

export const isSupplierOrder = (store, order) => supplierLines(store, order).length > 0;

// ---------- 地址：纯文本 → 省市区三级行政区划码 ----------

const MUNICIPALITIES = ['北京', '天津', '上海', '重庆'];

/**
 * 从订单地址文本里切出省 / 市 / 区。
 * 我们平台的地址簿是「省市区选择器拼接 + 手填详细地址」，存下来是一串纯文本
 * （例如「浙江省 台州市 三门县 沙柳街道外黎村166号」），没有存行政区划码。
 * 所以只能按字面切——切不出来就交给人工，绝不猜。
 */
export function parseAddress(text) {
  let rest = String(text || '').replace(/\s+/g, '');
  const out = { province: '', city: '', district: '', detail: rest };
  if (!rest) return out;

  // 直辖市：地址里通常只写「北京市朝阳区」，没有独立的「市」一级
  const municipal = MUNICIPALITIES.find(name => rest.startsWith(name));
  if (municipal) {
    out.province = municipal + '市';
    rest = rest.slice(municipal.length + 1);
    out.city = out.province;
  } else {
    let match = rest.match(/^(.{2,12}?(?:省|自治区|特别行政区))/);
    if (match) { out.province = match[1]; rest = rest.slice(match[1].length); }
    match = rest.match(/^(.{2,12}?(?:市|自治州|地区|盟))/);
    if (match) { out.city = match[1]; rest = rest.slice(match[1].length); }
  }

  const district = rest.match(/^(.{1,12}?(?:区|县|旗|市))/);
  if (district) { out.district = district[1]; rest = rest.slice(district[1].length); }
  out.detail = rest;
  return out;
}

const regionListOf = data => (Array.isArray(data) ? data : data?.regionList || data?.records || []);
const shortName = name => String(name || '').replace(/(省|市|自治区|特别行政区|自治州|地区|盟|区|县|旗)$/u, '');

/**
 * 行政区划码解析。对方 `getRegionByCode` 是「给父码、返回子列表」的逐级查询，
 * 所以按需拉取并缓存：全国省一次，某个省下辖的市一次，某个市下辖的区一次。
 * 缓存落在 settings（key=supplierRegions），重启不丢，也不会重复打接口。
 */
async function resolveShipArea(store, client, addressText) {
  const parsed = parseAddress(addressText);
  if (!parsed.province) return { code: '', parsed, reason: '地址里没有省份，无法确定配送区域' };

  const cache = store.setting(CACHE_KEY) || {};
  cache.provinces = cache.provinces || [];
  cache.cities = cache.cities || {};
  cache.districts = cache.districts || {};

  if (!cache.provinces.length) {
    const res = await client.getRegionByCode('');
    cache.provinces = regionListOf(res.data).map(row => ({ name: row.name, code: String(row.regionCode) }));
    store.setting(CACHE_KEY, cache);
  }

  const province = cache.provinces.find(row => shortName(row.name) === shortName(parsed.province))
    || cache.provinces.find(row => shortName(row.name).startsWith(shortName(parsed.province).slice(0, 2)));
  if (!province) return { code: '', parsed, reason: '对方区域表里没有这个省份：' + parsed.province };

  if (!cache.cities[province.code]) {
    const res = await client.getRegionByCode(province.code);
    cache.cities[province.code] = regionListOf(res.data).map(row => ({ name: row.name, code: String(row.regionCode) }));
    store.setting(CACHE_KEY, cache);
  }
  const cities = cache.cities[province.code];
  // 直辖市：二级只有「市辖区」这类占位节点，名称对不上时取第一条
  const city = cities.find(row => shortName(row.name) === shortName(parsed.city))
    || (MUNICIPALITIES.includes(shortName(parsed.province)) ? cities[0] : null);
  if (!city) return { code: '', parsed, reason: '对方区域表里没有这个城市：' + (parsed.city || '(空)') };

  if (!cache.districts[city.code]) {
    const res = await client.getRegionByCode(city.code);
    cache.districts[city.code] = regionListOf(res.data).map(row => ({ name: row.name, code: String(row.regionCode) }));
    store.setting(CACHE_KEY, cache);
  }
  const districts = cache.districts[city.code];
  const district = districts.find(row => shortName(row.name) === shortName(parsed.district));
  if (!district) return { code: '', parsed, reason: '对方区域表里没有这个区县：' + (parsed.district || '(空)') };

  return {
    code: [province.code, city.code, district.code].join(','),
    parsed,
    detail: parsed.detail || addressText,
    names: [province.name, city.name, district.name]
  };
}

// ---------- 提交代发 ----------

function markSupplierOrder(store, orderId, patch) {
  const fresh = store.order(orderId);
  if (!fresh) return null;
  const saved = store.saveOrder({ ...fresh, supplierOrder: { ...(fresh.supplierOrder || {}), ...patch } });
  return saved;
}

/**
 * 按外部单号（我们的订单号）把对方订单号查回来。
 *
 * 场景：submitOrder 其实成功了，但响应丢了 / 被判「重复提交」，本地没有 orderSn。
 * 不补回来就查不了物流、也申请不了售后——2026-12-02 的退款卡单就是栽在这里。
 */
async function recoverSupplierOrderSn(store, orderId, client) {
  try {
    const res = await client.getOrderDetailList(orderId);
    const rows = Array.isArray(res.data) ? res.data : (res.data?.list || []);
    const hit = rows.find(row => String(row.thirdOrderSn || '') === String(orderId)) || rows[0];
    if (!hit?.orderSn) return { ok: false, message: '对方查无此单' };
    markSupplierOrder(store, orderId, {
      status: 'submitted',
      orderSn: String(hit.orderSn),
      batchOrderSn: String(hit.batchOrderSn || ''),
      payAmount: hit.payAmount != null ? Number(hit.payAmount) : null,
      remoteStatus: Number(hit.orderStatus || 0),
      code: '',
      message: '',
      recoveredAt: nowIso(),
      recoveredFrom: 'getOrderDetailList'
    });
    return { ok: true, orderSn: String(hit.orderSn), remoteStatus: Number(hit.orderStatus || 0) };
  } catch (error) {
    return { ok: false, message: String(error?.message || error) };
  }
}

/** 事务内抢占：避免「支付回调」和「定时重试」同时给同一单下两次 */
function claimSubmit(store, orderId) {
  return store.transaction(() => {
    const order = store.order(orderId);
    if (!order) return { ok: false, reason: '订单不存在' };
    const state = order.supplierOrder || {};
    if (state.orderSn) return { ok: false, reason: '已提交过' };
    if (state.status === 'submitting' && Date.now() - Date.parse(state.claimedAt || 0) < CLAIM_TTL_MS) return { ok: false, reason: '正在提交' };
    if (Number(state.attempts || 0) >= SUBMIT_RETRY_LIMIT) return { ok: false, reason: '重试次数已用尽' };
    if (order.state === 'unpaid') return { ok: false, reason: '订单未付款' };
    if (order.fulfillment === 'pickup') return { ok: false, reason: '自提订单不需要代发' };
    // 必须确认订单里真有供应链商品：早期漏了这道判断，对全部待发货订单跑提交，
    // 把自己的洗发水订单也打成「代发失败」，后台全是假告警。
    if (!isSupplierOrder(store, order)) return { ok: false, reason: '不是供应链订单' };
    store.saveOrder({ ...order, supplierOrder: { ...state, status: 'submitting', claimedAt: nowIso(), attempts: Number(state.attempts || 0) + 1 } });
    return { ok: true, order };
  });
}

/**
 * 给一笔已付款订单提交代发。返回结构化结果，永不抛出网络错误——
 * 调用方（支付回调 / 定时任务）不需要 try/catch，失败信息已经写进订单。
 */
export async function submitSupplierOrder(store, orderInput, { client = createChangeCloud(changeCloudConfig()) } = {}) {
  const orderId = typeof orderInput === 'string' ? orderInput : orderInput?.id;
  const claim = claimSubmit(store, orderId);
  if (!claim.ok) return { ok: false, skipped: claim.reason };
  const order = claim.order;
  const lines = supplierLines(store, order);

  try {
    const area = await resolveShipArea(store, client, order.address?.address);
    if (!area.code) {
      markSupplierOrder(store, orderId, { status: 'needs-manual', code: 'ADDRESS_UNRESOLVED', message: area.reason, parsed: area.parsed, failedAt: nowIso() });
      return { ok: false, error: 'ADDRESS_UNRESOLVED', message: area.reason };
    }

    // 数量：买家买够了就按实买，不够起售量就补到起售量（差额记在 topUp，报表能看见）
    const goodsList = [];
    let topUp = 0;
    for (const { item, map } of lines) {
      const want = Number(item.quantity || 1);
      const min = Number(map.buyStartQty || 1);
      const qty = Math.max(want, min);
      if (qty > want) topUp += qty - want;
      goodsList.push({ skuId: remoteSkuId(map, item), goodsQty: qty });
    }

    // 下单前必查：可售范围 + 库存（对方要求，也避免扣了预付款才失败）
    // ⚠️ 返回字段是 sailState（1 可售）/ stockState（1 有货），不是 status/inventory ——
    // 2026-12-02 实测：按 status 判断会永远读不到值，等于这道校验形同虚设。
    const stockCheck = await client.checkSkuStock({
      itemDTOList: goodsList.map(row => ({ skuId: row.skuId, skuNum: row.goodsQty })),
      areaRegionCode: area.code.split(',').pop()
    });
    const unavailable = (stockCheck.data || []).filter(row => {
      if (row.sailState !== undefined && Number(row.sailState) !== 1) return true;
      if (row.stockState !== undefined && Number(row.stockState) !== 1) return true;
      if (row.inventory !== undefined && Number(row.inventory) < 1) return true;
      return false;
    });
    if (unavailable.length) {
      markSupplierOrder(store, orderId, {
        status: 'needs-manual',
        code: 'STOCK_CHECK_FAILED',
        message: '库存或配送范围校验未通过：' + (unavailable[0].msg || '该地址不可售或已无货'),
        detail: unavailable,
        failedAt: nowIso()
      });
      return { ok: false, error: 'STOCK_CHECK_FAILED', detail: unavailable };
    }

    const submitted = await client.submitOrder({
      goodsList,
      outOrderSn: order.id,
      shipName: String(order.address?.name || '会员').slice(0, 50),
      shipAddress: String(area.detail || order.address?.address || '').slice(0, 200),
      shipMobile: String(order.address?.phone || ''),
      shipAreaCode: area.code,
      buyerName: String(order.memberName || order.address?.name || '').slice(0, 50)
    });

    const data = submitted.data || {};
    markSupplierOrder(store, orderId, {
      status: 'submitted',
      orderSn: String(data.orderSn || ''),
      batchOrderSn: String(data.batchOrderSn || ''),
      payAmount: data.payAmount != null ? Number(data.payAmount) : null,
      goodsList,
      topUp,
      shipAreaCode: area.code,
      shipAreaNames: area.names || [],
      submittedAt: nowIso(),
      message: '',
      code: ''
    });
    store.audit(SYSTEM_ACTOR.subject, '供应链代发下单', 'orders/' + orderId);
    return { ok: true, orderSn: data.orderSn, payAmount: data.payAmount, topUp };
  } catch (error) {
    const code = error instanceof ChangeCloudError ? error.code : (error?.code || 'UNKNOWN');
    const message = error?.message || '未知错误';
    // 507033（1 分钟内重复提交）和 507108（订单已存在）都不是真失败——
    // 说明这笔对方已经下过了，必须按 outOrderSn 查单把真实单号补回来。
    // 2026-12-02 事故：507108 被当失败处理并留下一张没有 orderSn 的单，
    // 买家退款时拿不到对方单号，对方订单一直挂「待发货」。
    if (Number(code) === 507033 || Number(code) === 507108) {
      const recovered = await recoverSupplierOrderSn(store, orderId, client);
      if (recovered.ok) {
        store.audit(SYSTEM_ACTOR.subject, '代发提示已存在，按外部单号补回对方订单 ' + recovered.orderSn, 'orders/' + orderId);
        return { ok: true, recovered: true, orderSn: recovered.orderSn };
      }
      markSupplierOrder(store, orderId, {
        status: 'submitted-uncertain',
        code: String(code),
        message: '对方提示订单已存在，但查单未取到单号，需人工核对',
        failedAt: nowIso()
      });
      return { ok: false, error: code, message };
    }
    markSupplierOrder(store, orderId, { status: 'failed', code: String(code), message: String(message).slice(0, 300), failedAt: nowIso() });
    return { ok: false, error: code, message };
  }
}

// ---------- 同步物流 ----------

/**
 * 把对方订单的物流单号回填成我们的发货。
 *
 * 必须走 domain 的 `orderAction('ship')` 而不是自己改 state：
 * 发货这一步还要算结算快照、上报微信发货、写审计，自己改会漏掉后半截。
 */
export async function syncSupplierOrder(store, orderInput, { client = createChangeCloud(changeCloudConfig()) } = {}) {
  const orderId = typeof orderInput === 'string' ? orderInput : orderInput?.id;
  const order = store.order(orderId);
  const state = order?.supplierOrder || {};
  if (!state.orderSn) return { ok: false, skipped: '还没有供应链单号' };

  try {
    const detail = await client.getOrderDetail(state.orderSn);
    const data = detail.data || {};
    const status = Number(data.orderStatus ?? data.status ?? 0);
    const delivers = data.deliverList || data.deliveryList || [];
    const express = delivers.find(row => String(row.deliverySn || '').trim());

    const patch = {
      status: status >= 40 ? 'received' : status >= 30 ? 'shipped' : status >= 20 ? 'paid' : 'submitted',
      remoteStatus: status,
      syncedAt: nowIso()
    };
    markSupplierOrder(store, orderId, patch);

    if (!express) return { ok: true, status, shipped: false };

    const carrier = String(express.deliveryCorpName || express.deliveryCorp || express.expressCompany || '全境云发货').slice(0, 100);
    const trackingNo = String(express.deliverySn).slice(0, 100);
    const fresh = store.order(orderId);
    if (fresh.carrier === carrier && fresh.trackingNo === trackingNo) return { ok: true, status, shipped: true, unchanged: true };
    if (fresh.state === 'shipping') {
      orderAction(store, orderId, 'ship', { carrier, trackingNo }, SYSTEM_ACTOR);
      store.audit(SYSTEM_ACTOR.subject, '供应链回传物流：' + carrier + ' ' + trackingNo, 'orders/' + orderId);
      return { ok: true, status, shipped: true, carrier, trackingNo };
    }
    return { ok: true, status, shipped: true, unchanged: true };
  } catch (error) {
    markSupplierOrder(store, orderId, { syncError: String(error?.message || error).slice(0, 300), syncedAt: nowIso() });
    return { ok: false, error: error?.code || 'UNKNOWN', message: error?.message };
  }
}

// ---------- 售后：把我方退款推给对方 ----------

/**
 * 退款同意后，把售后申请推到全境云。
 *
 * 为什么必须推：对方只有收到售后单才会停止发货、把采购价退回我们的预付款账户。
 * 我们在自己后台点「同意退款」只影响买家这一侧（微信原路退回/券回补），
 * 供应链侧完全不知情——买家钱到账了，对方还在备货，钱和货两头空。
 *
 * 责任边界：本函数失败**不影响**已经完成的退款，只把错误写进订单等人工接管。
 */
export async function applySupplierReturn(store, orderInput, { refund = null, client = createChangeCloud(changeCloudConfig()) } = {}) {
  const orderId = typeof orderInput === 'string' ? orderInput : orderInput?.id;
  const order = store.order(orderId);
  if (!order) return { ok: false, skipped: '订单不存在' };
  if (!isSupplierOrder(store, order)) return { ok: false, skipped: '不是供应链订单' };

  let state = order.supplierOrder || {};
  if (state.returnSn) return { ok: true, skipped: '已申请过售后', returnSn: state.returnSn };
  if (client.config?.disabled) return { ok: false, skipped: '供应链未启用' };

  // 本地丢号：先把对方单号查回来
  if (!state.orderSn) {
    const recovered = await recoverSupplierOrderSn(store, orderId, client);
    if (!recovered.ok) {
      markSupplierOrder(store, orderId, { returnError: '查不到对方订单，售后需人工处理', returnFailedAt: nowIso() });
      return { ok: false, error: 'NO_REMOTE_ORDER', message: recovered.message };
    }
    state = store.order(orderId).supplierOrder || {};
  }

  try {
    const detail = (await client.getOrderDetail(state.orderSn)).data || {};
    const remoteStatus = Number(detail.orderStatus ?? 0);
    if (remoteStatus >= 40) {
      // 对方已确认收货：要走「退货退款 + 买家寄回」，我们平台还没有回寄物流入口
      markSupplierOrder(store, orderId, { status: 'needs-manual', returnError: '对方已确认收货，需走退货退款并回寄，暂需人工处理', returnFailedAt: nowIso() });
      return { ok: false, error: 'NEED_RETURN_GOODS' };
    }

    const remoteGoods = detail.goodsList || [];
    const partial = refund?.scope === 'partial';
    let lines = remoteGoods.map(g => ({
      goodsSpecId: String(g.goodsSpecId),
      goodsQuantity: Number(g.goodsQuantity || 1),
      unitPrice: Number(g.totalPrice || 0) / Math.max(1, Number(g.goodsQuantity || 1))
    }));

    if (partial) {
      const want = new Map();
      for (const item of refund.items || []) {
        const map = supplierProductMap(store, item.productId);
        if (map) want.set(remoteSkuId(map, item), (want.get(remoteSkuId(map, item)) || 0) + Number(item.quantity || 0));
      }
      lines = lines
        .map(row => ({ ...row, goodsQuantity: Math.min(row.goodsQuantity, want.get(row.goodsSpecId) || 0) }))
        .filter(row => row.goodsQuantity > 0);
      if (!lines.length) return { ok: false, error: 'NO_MATCHED_LINE', message: '退款商品在对方订单里找不到对应规格' };
    }

    const goodsList = lines.map(row => ({
      goodsQuantity: row.goodsQuantity,
      goodsSpecId: row.goodsSpecId,
      refundAmount: Number((row.unitPrice * row.goodsQuantity).toFixed(2))
    }));
    const refundAmount = Number(goodsList.reduce((sum, row) => sum + row.refundAmount, 0).toFixed(2));

    const res = await client.applyRefund({
      orderSn: state.orderSn,
      // 待发货只能「退款」；已发货只能「退货退款」；部分退是 5
      returnType: partial ? 5 : remoteStatus >= 30 ? 2 : 1,
      reason: '不想要了',
      refundReasonId: '6',
      goodsList,
      memo: partial ? '买家申请部分退款' : '买家申请退款，卖家同意',
      pictureurlList: []
    });

    const data = res.data || {};
    markSupplierOrder(store, orderId, {
      returnSn: String(data.returnSn || ''),
      returnType: data.returnType != null ? Number(data.returnType) : null,
      returnStatus: data.returnStatus != null ? Number(data.returnStatus) : null,
      returnAmount: refundAmount,
      returnAppliedAt: nowIso(),
      returnError: '',
      remoteStatus
    });
    store.audit(SYSTEM_ACTOR.subject, '同步供应链售后 ' + (data.returnSn || '') + '（应退 ¥' + refundAmount.toFixed(2) + '）', 'orders/' + orderId);
    return { ok: true, returnSn: String(data.returnSn || ''), refundAmount };
  } catch (error) {
    const code = error instanceof ChangeCloudError ? error.code : (error?.code || 'UNKNOWN');
    markSupplierOrder(store, orderId, {
      returnError: String(error?.message || error).slice(0, 300),
      returnErrorCode: String(code),
      returnFailedAt: nowIso()
    });
    return { ok: false, error: code, message: error?.message };
  }
}

// ---------- 售后状态回读 ----------

/** 对方售后终态：3 退款成功 / 9 退货退款成功 / 13 换货成功 / 18 仅退款成功 */
const RETURN_DONE = new Set([3, 9, 13, 18]);
/** 对方拒绝或关闭：2/4/7/10/14/17 —— 这种要人工接管，因为我们可能已经把钱退给买家了 */
const RETURN_REJECTED = new Set([2, 4, 7, 10, 14, 17]);

/**
 * 把对方售后单的最新状态同步回来。
 *
 * 对方状态机（仅退款类型 1）：1 待卖家审核 → 15/16 卖家同意 → 18 仅退款成功（或 3 退款成功）；
 * 拒绝是 17。我们提交后只拿到 status=1，不主动回读的话后台永远显示"待审核"，
 * 到底退没有、钱回没回预付款，谁也说不清。
 */
export async function syncSupplierReturn(store, orderInput, { client = createChangeCloud(changeCloudConfig()) } = {}) {
  const orderId = typeof orderInput === 'string' ? orderInput : orderInput?.id;
  const order = store.order(orderId);
  const state = order?.supplierOrder || {};
  if (!state.returnSn) return { ok: false, skipped: '还没有售后单' };
  if (RETURN_DONE.has(Number(state.returnStatus)) || RETURN_REJECTED.has(Number(state.returnStatus))) {
    return { ok: true, unchanged: true, returnStatus: state.returnStatus };
  }

  try {
    const detail = (await client.refundDetail(state.returnSn)).data || {};
    const status = Number(detail.returnStatus ?? state.returnStatus ?? 0);
    const patch = {
      returnStatus: status,
      returnStatusName: detail.returnStatusName || '',
      returnSyncedAt: nowIso()
    };
    if (RETURN_DONE.has(status)) patch.returnSettledAt = nowIso();
    if (RETURN_REJECTED.has(status)) {
      patch.returnRejectedAt = nowIso();
      patch.returnError = '对方拒绝或关闭售后：' + (detail.returnStatusName || status);
    }
    markSupplierOrder(store, orderId, patch);
    if (RETURN_DONE.has(status)) {
      store.audit(SYSTEM_ACTOR.subject, '供应链售后退款成功，退回采购价 ¥' + Number(detail.refundAmount ?? state.returnAmount ?? 0).toFixed(2), 'orders/' + orderId);
    }
    return { ok: true, returnStatus: status, returnStatusName: patch.returnStatusName, settled: RETURN_DONE.has(status) };
  } catch (error) {
    markSupplierOrder(store, orderId, { returnSyncError: String(error?.message || error).slice(0, 300), returnSyncedAt: nowIso() });
    return { ok: false, error: error?.code || 'UNKNOWN', message: error?.message };
  }
}

// ---------- 批量对账 ----------
const pendingSubmit = order => {
  const state = order.supplierOrder || {};
  if (state.orderSn) return false;
  if (['needs-manual', 'submitted-uncertain'].includes(state.status)) return false;
  if (Number(state.attempts || 0) >= SUBMIT_RETRY_LIMIT) return false;
  return ['shipping', 'receiving', 'commenting', 'completed'].includes(order.state);
};

const pendingSync = order => Boolean(order.supplierOrder?.orderSn) && ['shipping', 'receiving'].includes(order.state);

/** 本地已退款、但售后还没推给对方的单（对方会照常发货，必须补推） */
const pendingReturn = (store, order, refundedOrderIds) => {
  if (!refundedOrderIds.has(order.id)) return false;
  const state = order.supplierOrder || {};
  if (state.returnSn || state.returnError) return false;
  return isSupplierOrder(store, order);
};

/**
 * 定时对账：补提交失败的单、把对方已发货的单回填物流、补推漏掉的售后。
 * 回调会丢（对方消息池恒为 0），所以只能主动查。
 */
export async function reconcileSupplierOrders(store, { client = createChangeCloud(changeCloudConfig()), limit = 20 } = {}) {
  if (client.config?.disabled) return { skipped: 'disabled' };
  const orders = store.orders();
  const refundedOrderIds = new Set(
    store.all('refunds')
      .filter(row => ['approved', 'refunding', 'refunded'].includes(row.status))
      .map(row => row.orderId)
  );
  const toSubmit = orders.filter(pendingSubmit).slice(0, limit);
  const toSync = orders.filter(pendingSync).slice(0, limit);
  const toReturn = orders.filter(order => pendingReturn(store, order, refundedOrderIds)).slice(0, limit);
  // 已提交售后但还没到终态的单，回读对方状态（否则后台永远停在「待审核」）
  const toReturnSync = orders
    .filter(order => {
      const status = Number(order.supplierOrder?.returnStatus || 0);
      return order.supplierOrder?.returnSn && !RETURN_DONE.has(status) && !RETURN_REJECTED.has(status);
    })
    .slice(0, limit);
  const result = { submitted: 0, submitFailed: 0, synced: 0, shipped: 0, returned: 0, returnSynced: 0, errors: [] };

  for (const order of toSubmit) {
    const r = await submitSupplierOrder(store, order, { client });
    if (r.ok) result.submitted++; else if (!r.skipped) { result.submitFailed++; result.errors.push({ orderId: order.id, error: r.error, message: r.message }); }
  }
  for (const order of toSync) {
    const r = await syncSupplierOrder(store, order, { client });
    if (r.ok) { result.synced++; if (r.shipped && !r.unchanged) result.shipped++; }
  }
  for (const order of toReturn) {
    const r = await applySupplierReturn(store, order, { client });
    if (r.ok && !r.skipped) result.returned++; else if (!r.skipped && r.error) result.errors.push({ orderId: order.id, error: r.error, message: r.message });
  }
  for (const order of toReturnSync) {
    // 刚补推售后的单下一轮再同步，避免同一轮刚建的单立刻查（对方可能还没落库）
    if (toReturn.some(row => row.id === order.id)) continue;
    const r = await syncSupplierReturn(store, order, { client });
    if (r.ok && !r.unchanged) result.returnSynced++;
    else if (!r.ok && r.error) result.errors.push({ orderId: order.id, error: r.error, message: r.message });
  }
  return result;
}
