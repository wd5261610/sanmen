/**
 * 物流轨迹统一入口。
 *
 * 为什么不用微信 path/get：它**只能查微信物流助手自己下的运单**。
 * 线上 46 笔已发货单没有一笔是微信取号的（全是风火递打单/手工录入/供应链回传），
 * 实测一律 errcode=40199 waybill_id not found（微信官方社区运营口径：「只能查询通过物流助手下单的运单轨迹」）。
 *
 * 所以按订单特征分三条来源：
 *   ① 供应链代发（order.supplierOrder.orderSn 存在）→ 全境云 getOrderExpress
 *      实测：连供应链内部号（435478569715515）都能查到完整韵达轨迹，且免费，
 *      不需要再花钱调第三方。这条优先，因为它同时兼容「真快递单号」和「内部号」。
 *   ② 微信物流助手取过号（order.express.waybillId）→ 微信 path/get（只有这种单微信才认）
 *   ③ 其他自营/商家自己发的普通快递 → 快递鸟即时查询（RequestType=1002）
 *
 * 查不到一律**降级返回**，不抛错：轨迹查不到是常态（未揽收、渠道没配、额度用完），
 * 不能因为查不到就让会员的「查看物流」报错。
 *
 * 快递鸟两个必须知道的约束（官方文档）：
 *   · 签名 = Base64(MD5(请求内容(未编码) + AppKey))，只拼 AppKey，没有 AppSecret；
 *   · 即时查询每日上限 500 次 → 必须走本地缓存 + 每日配额闸，否则会员狂点就刷爆。
 */
import crypto from 'node:crypto';
import { createChangeCloud, changeCloudConfig } from './changecloud.mjs';

/**
 * 微信轨迹查询的注入点。
 *
 * 依赖方向必须是单向的：express-shipping → logistics-track。
 * 这里**不能** import express-shipping（它会 import 本模块做委托，形成循环），
 * 所以微信那段能力由 express-shipping 在加载时通过 useWechatPath 注入进来。
 */
let injectedWechatPath = null;
export function useWechatPath(fn) { injectedWechatPath = fn; }
export function resetWechatPath() { injectedWechatPath = null; }

/** 取号服务商是不是微信：只读配置，不 import express-shipping */
const isWechatProvider = store => String(store?.setting?.('config')?.expressProvider || 'wechat') !== 'fhd';

/** 快递鸟即时查询：官方文档「接口指令 1002」，正式地址 */
const KDNIAO_URL = 'https://api.kdniao.com/Ebusiness/EbusinessOrderHandle.aspx';
const KDNIAO_REQUEST_TYPE = '1002';
/** 官方每日 500 次，留 50 次余量给人工排查 */
const KDNIAO_DAILY_LIMIT = 450;
/** 缓存时长：签收永久、在途 10 分钟、未揽收 5 分钟 */
const TTL_SIGNED = 0;
const TTL_MOVING = 10 * 60 * 1000;
const TTL_EMPTY = 5 * 60 * 1000;
/** 渠道异常时短暂冷却，避免连续失败把配额刷光 */
const TTL_ERROR = 60 * 1000;

const text = value => String(value ?? '').trim();

export function kdniaoConfigFromEnv(env = process.env) {
  return {
    eBusinessId: text(env.FHBOSS_KDNIAO_EBUSINESS_ID),
    appKey: text(env.FHBOSS_KDNIAO_APP_KEY),
    disabled: env.FHBOSS_KDNIAO === '0'
  };
}

/** 后台展示用：两条通道各自能不能用 */
export function logisticsStatus(store) {
  const cfg = kdniaoConfigFromEnv();
  const kdReady = Boolean(cfg.eBusinessId && cfg.appKey) && !cfg.disabled;
  let supplierReady = false;
  let supplierReason = '';
  try {
    const cc = changeCloudConfig();
    supplierReady = Boolean(cc.appKey && cc.appSecret) && !cc.disabled;
    if (!supplierReady) supplierReason = cc.disabled ? '已通过环境变量关闭' : '未配置全境云 AppKey/AppSecret';
  } catch { supplierReason = '全境云配置读取失败'; }
  const quota = quotaState(store);
  return {
    kdniao: {
      enabled: kdReady,
      reason: kdReady ? '' : (cfg.disabled ? '已通过环境变量 FHBOSS_KDNIAO=0 关闭' : '未配置 FHBOSS_KDNIAO_EBUSINESS_ID / FHBOSS_KDNIAO_APP_KEY'),
      usedToday: quota.count,
      dailyLimit: KDNIAO_DAILY_LIMIT,
      remaining: Math.max(0, KDNIAO_DAILY_LIMIT - quota.count)
    },
    supplier: { enabled: supplierReady, reason: supplierReady ? '' : supplierReason },
    wechat: { enabled: isWechatProvider(store), reason: '仅能查微信物流助手自己取的号，手工单号一律 40199' }
  };
}

// ---------- 快递公司识别 ----------

/**
 * 中文名/拼音/单号前缀 → 快递鸟编码。
 * 单号前缀比 carrier 字段可靠：线上「全境云发货」名下混着圆通 YT 和极兔 JT 真单号，
 * 只看 carrier 会全部认不出来。
 */
const CARRIER_ALIASES = [
  { code: 'JTSD', name: '极兔速递', keys: ['极兔', 'jitu', 'jtsd'] },
  { code: 'YTO', name: '圆通速递', keys: ['圆通', 'yuantong', 'yto'] },
  { code: 'ZTO', name: '中通快递', keys: ['中通', 'zhongtong', 'zto'] },
  { code: 'STO', name: '申通快递', keys: ['申通', 'shentong', 'sto'] },
  { code: 'YD', name: '韵达速递', keys: ['韵达', 'yunda'] },
  { code: 'SF', name: '顺丰速运', keys: ['顺丰', 'shunfeng'] },
  { code: 'JD', name: '京东物流', keys: ['京东', 'jingdong'] },
  { code: 'DBL', name: '德邦快递', keys: ['德邦', 'debang'] },
  { code: 'EMS', name: 'EMS', keys: ['ems', '邮政特快'] },
  { code: 'YZPY', name: '邮政快递包裹', keys: ['邮政', 'china post'] },
  { code: 'HTKY', name: '百世快递', keys: ['百世', '汇通', 'baishi'] },
  { code: 'HHTT', name: '天天快递', keys: ['天天'] },
  { code: 'ZJS', name: '宅急送', keys: ['宅急送'] },
  { code: 'UC', name: '优速快递', keys: ['优速'] }
];

/** 单号前缀 → 编码。只认高置信前缀，纯数字不猜（圆通/中通/申通都可能） */
const PREFIX_RULES = [
  [/^JT/i, 'JTSD'],
  [/^YT/i, 'YTO'],
  [/^ZTO/i, 'ZTO'],
  [/^ZT/i, 'ZTO'],
  [/^STO/i, 'STO'],
  [/^YD/i, 'YD'],
  [/^SF/i, 'SF'],
  [/^JD/i, 'JD'],
  [/^DP/i, 'DBL'],
  // 国际/EMS 单号形如 EA123456789CN，只认「E + 一个字母 + 数字」，别把 E 开头的都算成 EMS
  [/^E[A-Z]\d{8,}/i, 'EMS']
];

/**
 * 返回 { code, name } 或 null。
 * 先看单号前缀（更可靠），再看 carrier 里的中文名。
 */
export function guessCarrier(waybillId, carrierName = '') {
  const no = text(waybillId);
  for (const [pattern, code] of PREFIX_RULES) {
    if (pattern.test(no)) return toCarrier(code);
  }
  const name = text(carrierName).toLowerCase();
  if (name) {
    for (const row of CARRIER_ALIASES) {
      if (row.keys.some(key => name.includes(key))) return { code: row.code, name: row.name };
    }
  }
  return null;
}

function toCarrier(code) {
  const hit = CARRIER_ALIASES.find(row => row.code === code);
  return hit ? { code: hit.code, name: hit.name } : { code, name: code };
}

// ---------- 时间解析 ----------

/**
 * 快递鸟返回「2014/06/25 08:05:37」，全境云返回「2026-12-11 12:54:11」，**都是北京时间**。
 * 不能用 new Date(str)：服务器时区若不是 +08:00 会整体偏 8 小时（轨迹时间显示成半夜）。
 * 这里显式按 UTC+8 换算成 Unix 秒。
 */
export function beijingSeconds(value) {
  const m = String(value ?? '').match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return 0;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5], +(m[6] || 0)) / 1000);
}

/** 快递鸟 Traces 没有节点类型，按关键词判阶段，供前端时间轴标色 */
const TYPE_RULES = [
  // 必须严格：「已暂存至代收点，请及时领取」是**待取件**不是签收，
  // 所以不能写成 /代收点.*(已取|领取)/，否则待取的件会显示成已签收。
  { type: 300003, re: /已签收|已领取|已取件|签收人|本人签收|代收点.*已取|取件成功/ },
  { type: 300004, re: /拒收|签收失败|退回/ },
  { type: 300002, re: /派送|派件|正在为您派送/ },
  { type: 100001, re: /已收件|已揽收|揽件|收寄/ },
  { type: 400002, re: /滞留|异常|延误|丢失|破损/ }
];

export const pathTypeNames = {
  100001: '已揽收', 100002: '揽收失败', 100003: '已分配快递员',
  200001: '运输中', 300002: '派送中', 300003: '已签收', 300004: '签收失败',
  400001: '已取消', 400002: '异常'
};

export function pathTypeTone(type) {
  if ([100002, 300004, 400001, 400002].includes(type)) return 'bad';
  if (type === 300003) return 'done';
  if (type === 100001 || type === 300002) return 'active';
  return 'normal';
}

function classify(msg) {
  for (const rule of TYPE_RULES) if (rule.re.test(msg)) return rule.type;
  return 200001;
}

const STATE_NAMES = { 0: '暂无轨迹', 1: '已揽收', 2: '在途', 3: '已签收', 4: '问题件' };

// ---------- 快递鸟 ----------

/** 可注入的 fetch，测试里替换掉，不真打外网 */
let injectedFetch = null;
export function useLogisticsFetch(fetcher) { injectedFetch = fetcher; }
export function resetLogisticsFetch() { injectedFetch = null; }

/**
 * 快递鸟签名：Base64(MD5(请求内容(未编码) + AppKey))。
 * 注意只拼 AppKey —— 网上不少文章写成 AppSecret + AppKey，是错的（那是另一套老接口）。
 */
export function kdniaoSign(requestData, appKey) {
  return crypto.createHash('md5').update(String(requestData) + String(appKey), 'utf8').digest('base64');
}

/** 每日配额：按北京时间切日，落在 settings 里，重启不丢 */
function quotaState(store) {
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const row = store?.setting?.('kdniaoQuota') || {};
  if (text(row.date) !== today) return { date: today, count: 0 };
  return { date: today, count: Number(row.count) || 0 };
}

function bumpQuota(store) {
  const state = quotaState(store);
  const next = { date: state.date, count: state.count + 1, updatedAt: new Date().toISOString() };
  // store.setting(key, value) 是双用途：带 value 就是写，别写成 setSetting（不存在）
  try { store.setting('kdniaoQuota', next); } catch { /* 配额写失败的后果只是少算一次，不影响主流程 */ }
  return next;
}

/**
 * 调快递鸟即时查询。返回 { ok, nodes, state, stateName, reason }，不抛错。
 * 调用前必须先确认配额与配置，别把异常抛给会员。
 */
async function queryKdniao(store, { waybillId, shipperCode, phone = '' }) {
  const cfg = kdniaoConfigFromEnv();
  if (cfg.disabled || !cfg.eBusinessId || !cfg.appKey) {
    return { ok: false, reason: 'not-configured', message: '该单物流信息暂未开通在线查询，可复制运单号到快递100查询' };
  }
  const quota = quotaState(store);
  if (quota.count >= KDNIAO_DAILY_LIMIT) {
    return { ok: false, reason: 'quota-exceeded', message: '今日物流查询次数已用完，请明天再看' };
  }

  const payload = { OrderCode: '', ShipperCode: shipperCode, LogisticCode: waybillId };
  // 顺丰必须传寄/收件人手机号后四位，否则查不到
  if (shipperCode === 'SF' && text(phone)) payload.CustomerName = text(phone).slice(-4);
  const requestData = JSON.stringify(payload);
  const body = new URLSearchParams({
    RequestData: requestData,
    EBusinessID: cfg.eBusinessId,
    RequestType: KDNIAO_REQUEST_TYPE,
    DataSign: kdniaoSign(requestData, cfg.appKey),
    DataType: '2'
  });

  const fetcher = injectedFetch || fetch;
  let data;
  let requested = false;
  try {
    requested = true;
    const response = await fetcher(KDNIAO_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: body.toString(),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) return { ok: false, reason: 'http-' + response.status, message: '物流查询服务暂时不可用' };
    data = await response.json();
  } catch (error) {
    return { ok: false, reason: 'network', message: '物流查询服务暂时不可用：' + (error?.message || '网络异常') };
  } finally {
    // 只要真发出去了就计一次（每日 500 次是硬上限）；放在 finally 避免成功/失败两条路重复计数
    if (requested) bumpQuota(store);
  }

  // 快递鸟查不到时 Success=false 且不给 Reason，属于正常情况不是故障
  const succeeded = data?.Success === true || data?.Success === 'true' || data?.Success === 1;
  if (!succeeded) {
    const reason = text(data?.Reason);
    return { ok: false, reason: 'no-trace', message: reason || '快递员揽收后才会有轨迹，请稍后再看' };
  }
  const traces = Array.isArray(data.Traces) ? data.Traces : [];
  const nodes = traces
    .map(row => {
      const at = beijingSeconds(row.AcceptTime);
      const msg = text(row.AcceptStation);
      const type = classify(msg);
      return { at, text: msg, type, typeName: pathTypeNames[type] || '运输更新', tone: pathTypeTone(type) };
    })
    .filter(node => node.at && node.text)
    .sort((a, b) => a.at - b.at);
  const state = Number(data.State);
  return {
    ok: nodes.length > 0,
    reason: nodes.length ? '' : 'no-trace',
    message: nodes.length ? '' : '快递员揽收后才会有轨迹，请稍后再看',
    nodes,
    state: Number.isFinite(state) ? state : 0,
    stateName: STATE_NAMES[state] || '',
    carrier: toCarrier(shipperCode).name
  };
}

// ---------- 全境云 ----------

let injectedSupplier = null;
export function useSupplierClient(client) { injectedSupplier = client; }
export function resetSupplierClient() { injectedSupplier = null; }

function supplierClient() {
  if (injectedSupplier) return injectedSupplier;
  return createChangeCloud(changeCloudConfig());
}

/**
 * 全境云轨迹：返回 data[0].deliveryUpdateVOList（最新在前），统一转成升序节点。
 * 该接口连供应链内部号（如 435478569715515）都能查到，所以优先于快递鸟。
 */
async function querySupplier(store, order) {
  const orderSn = text(order?.supplierOrder?.orderSn);
  if (!orderSn) return { ok: false, reason: 'not-supplier' };
  const waybillId = text(order?.trackingNo);
  try {
    const res = await supplierClient().getOrderExpress({ orderSn, deliverySn: waybillId });
    const row = (Array.isArray(res?.data) ? res.data : [])[0] || {};
    const list = Array.isArray(row.deliveryUpdateVOList) ? row.deliveryUpdateVOList : [];
    const nodes = list
      .map(item => {
        const at = beijingSeconds(item.time);
        const msg = text(item.context) || text(item.title);
        const type = classify(msg);
        return { at, text: msg, type, typeName: pathTypeNames[type] || '运输更新', tone: pathTypeTone(type) };
      })
      .filter(node => node.at && node.text)
      .sort((a, b) => a.at - b.at);
    const signed = nodes.some(node => node.type === 300003);
    return {
      ok: nodes.length > 0,
      reason: nodes.length ? '' : 'no-trace',
      message: nodes.length ? '' : '供应链已发货，快递员揽收后才会有轨迹',
      nodes,
      state: signed ? 3 : nodes.length ? 2 : 0,
      stateName: signed ? '已签收' : nodes.length ? '在途' : '暂无轨迹',
      carrier: text(row.expressName) || text(order?.carrier)
    };
  } catch (error) {
    return { ok: false, reason: 'supplier-error', message: '供应链物流信息暂时取不到：' + (error?.message || '接口异常') };
  }
}

// ---------- 缓存 ----------

function cacheFresh(cache, waybillId) {
  if (!cache || cache.waybillId !== waybillId) return false;
  if (cache.expiresAt === null) return true;          // 已签收：永久有效
  return Number(cache.expiresAt) > Date.now();
}

function cacheTtl(result) {
  if (result.state === 3) return TTL_SIGNED;          // 签收后不会再变
  if (result.nodes?.length) return TTL_MOVING;
  if (result.reason === 'error' || result.reason === 'network') return TTL_ERROR;
  return TTL_EMPTY;
}

function saveCache(store, order, waybillId, result) {
  // 订单没落库（临时构造的对象，多见于测试和一次性脚本）就别硬写，
  // 否则 saveOrder 会拿 undefined 的 id/memberId 插出一条坏数据
  const current = store.order(order?.id);
  if (!current) return null;
  const ttl = cacheTtl(result);
  const now = Date.now();
  const cache = {
    waybillId,
    source: result.source,
    carrier: result.carrier || '',
    nodes: result.nodes || [],
    state: result.state ?? 0,
    stateName: result.stateName || '',
    message: result.message || '',
    fetchedAt: new Date(now).toISOString(),
    expiresAt: ttl === TTL_SIGNED ? null : now + ttl
  };
  try {
    store.saveOrder({ ...current, trackCache: cache });
  } catch { /* 缓存写失败只影响下次多查一次，不影响本次返回 */ }
  return cache;
}

/** 方便后台排查：清掉某一单的缓存 */
export function clearTrackCache(store, orderId) {
  const order = store.order(orderId);
  if (!order) return null;
  const next = { ...order };
  delete next.trackCache;
  return store.saveOrder(next);
}

// ---------- 统一入口 ----------

/**
 * 查订单轨迹。**永不抛错**，查不到就返回 ok:false + 人话 message。
 *
 * @param {object} store
 * @param {object} order
 * @param {object} options { force: 跳过缓存 }
 * @returns {{ ok:boolean, source:string, message:string, waybillId:string, carrier:string,
 *             nodes:Array, state:number, stateName:string, cached:boolean,
 *             searchUrl:string, waybillToken:string }}
 */
export async function trackOrder(store, order, { force = false } = {}) {
  const waybillId = text(order?.express?.waybillId) || text(order?.trackingNo);
  const carrier = text(order?.express?.deliveryName) || text(order?.carrier);

  if (!waybillId) {
    return {
      ok: false, source: 'none', message: order?.fulfillment === 'pickup'
        ? '自提订单没有物流轨迹，请凭核销码到店提货'
        : '该订单还没有运单号，发货后即可查看物流',
      waybillId: '', carrier: '', nodes: [], state: 0, stateName: '', cached: false,
      searchUrl: '', waybillToken: ''
    };
  }

  const cache = order?.trackCache;
  if (!force && cacheFresh(cache, waybillId)) {
    return {
      ok: Boolean(cache.nodes?.length), source: cache.source, reason: '', message: cache.message || '',
      waybillId, carrier: cache.carrier || carrier, nodes: cache.nodes || [],
      state: cache.state || 0, stateName: cache.stateName || '', cached: true,
      searchUrl: searchUrlOf(cache.carrier || carrier, waybillId), waybillToken: ''
    };
  }

  let result = null;

  // ① 供应链代发优先：免费且兼容内部号
  if (order?.supplierOrder?.orderSn) {
    const supplier = await querySupplier(store, order);
    if (supplier.ok || supplier.reason !== 'supplier-error') {
      result = { ...supplier, source: 'supplier' };
    } else {
      // 全境云挂了才退回快递鸟，但内部号快递鸟查不到，所以只在能认出快递公司时试
      const guess = guessCarrier(waybillId, carrier);
      result = guess
        ? { ...(await queryKdniao(store, { waybillId, shipperCode: guess.code, phone: order?.address?.phone })), source: 'kdniao' }
        : { ...supplier, source: 'supplier' };
    }
  }

  // ② 微信物流助手取过号 → 微信 path/get（唯一它认的场景）
  if (!result && order?.express?.waybillId && isWechatProvider(store) && injectedWechatPath) {
    try {
      const raw = await injectedWechatPath(store, { ...order, trackingNo: order.express.waybillId });
      result = { ok: true, source: 'wechat', message: '', nodes: raw.nodes || [], state: 0, stateName: '', carrier: raw.carrier };
    } catch { /* 微信查不到就走快递鸟 */ }
  }

  // ③ 普通快递 → 快递鸟
  if (!result) {
    const guess = guessCarrier(waybillId, carrier);
    if (!guess) {
      result = {
        ok: false, source: 'none', reason: 'unsupported',
        message: '系统认不出这家快递（' + (carrier || '未填写') + '），请复制单号到快递100查询',
        nodes: [], state: 0, stateName: ''
      };
    } else {
      result = { ...(await queryKdniao(store, { waybillId, shipperCode: guess.code, phone: order?.address?.phone })), source: 'kdniao' };
      if (!result.carrier) result.carrier = guess.name;
    }
  }

  // 供应链回传的是真快递名（订单上写的是「全境云发货」这个代称，不能拿来展示）；
  // 其余情况保留订单里运营自己填的名字，别用映射表里的标准名把它改掉。
  const finalCarrier = result.source === 'supplier' ? (result.carrier || carrier) : (carrier || result.carrier);
  // 渠道异常/未配置不写缓存，免得把「临时故障」缓存成「没轨迹」
  const transient = !result.ok && ['error', 'network', 'supplier-error', 'not-configured', 'quota-exceeded'].includes(result.reason);
  if (!transient && result.source !== 'none') saveCache(store, order, waybillId, { ...result, carrier: finalCarrier });

  return {
    ok: Boolean(result.ok),
    source: result.source,
    reason: result.reason || '',
    message: result.message || '',
    waybillId,
    carrier: finalCarrier,
    nodes: result.nodes || [],
    state: result.state ?? 0,
    stateName: result.stateName || '',
    cached: false,
    searchUrl: searchUrlOf(finalCarrier, waybillId),
    waybillToken: ''
  };
}

/** 查不到时的兜底出口：后台直接给个能点开的网页查询链接 */
function searchUrlOf(carrier, waybillId) {
  const no = text(waybillId);
  if (!no) return '';
  return 'https://www.kuaidi100.com/chaxun?nu=' + encodeURIComponent(no);
}
