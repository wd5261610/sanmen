/**
 * 风火递 · 打单业务层（2026-12-03）
 *
 * 分工：
 *   fhd-express.mjs  只负责调接口与验签（签名、表单、错误码翻译）
 *   本模块           负责业务：把订单翻译成交易报文、幂等推送、回调落库并推进订单状态
 *
 * 两条硬规则（来自接口文档，写错会被静默拒绝）：
 *   1. tradeId 长度 < 32，且同一 tradeId 重复推送是「更新」不是「新建」，所以直接拿订单号；
 *   2. `created` 必须是 `YYYY-MM-DD HH:mm:ss`，且风火递只收近三个月的单。
 *
 * 状态映射：订单「待发货」→ status=1；已发货 → 2；关闭/退款完成 → 3。
 * 单号回来只有一条合法路径：回调 → 复用 domain.orderAction('ship')，
 * 这样结算快照、微信发货上报、会员可见物流全都自动跟着走，不另造状态机。
 */
import { createHash } from 'node:crypto';
import { orderAction } from './domain.mjs';
import { isSupplierOrder } from './supplier-order.mjs';
import { fhdConfigFromEnv, createFhdClient } from './fhd-express.mjs';
import { parseRegion, regionDetail } from './express-shipping.mjs';
import { afterDelivery } from './print-dispatch.mjs';

const S = 100; // 订单金额以「分」存储，报文要「元」

/**
 * 商品编码：风火递对长度有硬限制。
 *
 * 实测 2026-12-03：`products-82487655-2017-40e9-b2ed-d03f2c4291d7`（45 位）被拒，
 * 接口只回 `rcode=1 / data=请求异常`，真实原因在 `errorCodeFinal=商品编号太长了`。
 * 同批 30 位的编码能过，所以按 32 位封顶，超长时保留前 24 位 + 7 位短哈希（防撞车）。
 */
function itemCode(value, index) {
  const raw = text(value) || 'item' + (index + 1);
  // 实测边界：45 位被拒（errorCodeFinal=商品编号太长了），30 位能过；
  // 收到 32 位仍然进不了待发货列表（2026-12-03），所以按 **30 位** 封顶。
  if (raw.length <= 30) return raw;
  return raw.slice(0, 24) + '-' + createHash('sha1').update(raw).digest('hex').slice(0, 5);
}
const text = value => String(value ?? '').trim();

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

let injected = null;
export function useFhdClient(instance) { injected = instance; }
export function resetFhdClient() { injected = null; }
function client() { return injected || createFhdClient(fhdConfigFromEnv()); }

/**
 * 平台侧配置。**单一来源是 config**（即后台「物流与展示配置」那张表单），
 * 因为 pid/psecret 属密钥走环境变量，merchantId 属运营可变项，混在两处会让人找不到改哪儿。
 */
export function fhdSettings(store) {
  const row = store.setting('config') || {};
  return {
    merchantId: text(row.fhdMerchantId),
    merchantName: text(row.fhdMerchantName),
    updatedAt: text(row.updatedAt),
    // 自动推单：默认**关**。订单只在后台点「发货」时才推给风火递，
    // 这样风火递端的「自动打印」任务只会在人确认发货时取号出纸，不会下单即烧面单号
    // （菜鸟面单有张数限制、接口按次计费，退款/取消前不该出纸）。
    // 想回到「下单即推送」：scripts/fhd-status.mjs --autopush on
    autoPush: row.fhdAutoPush === true,
    // 最近一次「检查授权」的结果：0=已绑定。自动推单只认这个字段，
    // 没授权就推必然失败，不能每 30 秒撞一次墙烧调用次数。
    bindStatus: row.fhdBindStatus === undefined || row.fhdBindStatus === null ? null : Number(row.fhdBindStatus),
    bindCheckedAt: text(row.fhdBindCheckedAt)
  };
}

export function saveFhdSettings(store, input = {}, actor = {}) {
  if (actor.role !== 'admin') fail('请登录平台后台', 401);
  const config = store.setting('config') || {};
  const merchantId = text(input.merchantId ?? config.fhdMerchantId).slice(0, 64);
  const merchantName = text(input.merchantName ?? config.fhdMerchantName).slice(0, 64);
  store.setting('config', {
    ...config,
    fhdMerchantId: merchantId,
    fhdMerchantName: merchantName
  });
  store.audit(actor.subject || 'unknown', '保存风火递配置：商户 ' + (merchantId || '(空)'), JSON.stringify({ merchantId, merchantName }));
  return fhdView(store);
}

/** 后台展示：通道状态 + 商户绑定状态 + 授权链接（未绑定时给运营直接用） */
export function fhdView(store) {
  const settings = fhdSettings(store);
  const status = client().status();
  const authUrl = status.enabled && settings.merchantName
    ? client().merchantAuthUrl({ merchantId: settings.merchantId || 'haohuo-main', merchantName: settings.merchantName })
    : '';
  return {
    provider: 'fhd',
    ...status,
    settings,
    merchantBound: Boolean(settings.merchantId),
    authUrl,
    ready: Boolean(status.enabled && settings.merchantId),
    hint: !status.enabled ? status.reason
      : !settings.merchantId ? '还没绑定商户：把授权链接给实际打单的人，用微信扫一次'
        : ''
  };
}

/** 授权链接：merchantId 必填、merchantName 自填（风火递后台按这个名字认商户） */
export function fhdAuthUrl(store, { merchantId, merchantName } = {}) {
  const settings = fhdSettings(store);
  const id = text(merchantId) || settings.merchantId || 'haohuo-main';
  const name = text(merchantName) || settings.merchantName || '渔洲易选商城';
  return client().merchantAuthUrl({ merchantId: id, merchantName: name });
}

/** 校验授权是否真的生效：bindStatus 0 = 已绑定 */
export async function checkFhdMerchant(store) {
  const settings = fhdSettings(store);
  if (!settings.merchantId) return { ok: false, reason: '还没填写商户编号' };
  const row = await client().getMerchant(settings.merchantId);
  const bindStatus = Number(row?.bindStatus ?? 1);
  // 结果落库：自动推单靠这个字段判断「能不能推」，否则要么每轮盲推失败、要么永远不推
  const config = store.setting('config') || {};
  store.setting('config', { ...config, fhdBindStatus: bindStatus, fhdBindCheckedAt: new Date().toISOString() });
  return {
    ok: bindStatus === 0,
    merchantId: text(row?.merchantId || settings.merchantId),
    merchantName: text(row?.merchantName || settings.merchantName),
    status: Number(row?.status ?? 0),
    bindStatus,
    checkedAt: new Date().toISOString(),
    reason: bindStatus === 0 ? '' : '商户未绑定：请让打单的人用授权链接扫码'
  };
}

const pad = value => String(value).padStart(2, '0');

/** 'YYYY-MM-DD HH:mm:ss'（风火递要求，且只收近三个月） */
export function fhdTime(value) {
  const date = value ? new Date(value) : new Date();
  const d = Number.isFinite(date.getTime()) ? date : new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

/** 商品图必须是绝对 URL，相对路径风火递拿不到 */
function absoluteAsset(store, value) {
  const raw = text(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw.slice(0, 250);
  const origin = text(store.setting('config')?.assetOrigin || process.env.FHBOSS_PUBLIC_ORIGIN || 'https://api.haohuomall.cn').replace(/\/+$/, '');
  return (origin + (raw.startsWith('/') ? raw : '/' + raw)).slice(0, 250);
}

/** 订单状态 → 风火递 status（1 待发货 / 2 已发货 / 3 关闭） */
export function fhdTradeStatus(order) {
  if (!order) return 3;
  if (['cancelled', 'refunded', 'closed'].includes(order.state)) return 3;
  if (order.state === 'shipping') return 1;
  return 2;
}

/** 退款状态 → 0 未退款 / 1 退款中 / 2 退款成功 / 3 退款关闭 */
export function fhdRefundStatus(order) {
  const refunds = Array.isArray(order?.refunds) ? order.refunds : [];
  if (!refunds.length) return 0;
  const latest = refunds[refunds.length - 1];
  const status = text(latest?.status);
  if (['rejected', 'cancelled', 'closed'].includes(status)) return 3;
  if (['completed', 'refunded', 'success'].includes(status)) return 2;
  return 1;
}

/**
 * 订单 → 风火递交易报文（3.8 pushMerchantTrade）。
 * 只做字段搬运，不做业务判断；金额分转元、地址拆省市区。
 */
export function buildFhdTrade(store, order, settings = fhdSettings(store), options = {}) {
  if (!order) fail('订单不存在', 404);
  if (!settings.merchantId) fail('还没绑定风火递商户，请先在物流配置里完成授权', 409);
  if (order.fulfillment === 'pickup') fail('自提订单不需要打单', 409);
  if (!order.address?.name || !order.address?.phone || !order.address?.address) fail('订单收货信息不完整，无法推送打单', 409);

  const region = parseRegion(order.address.address);
  const detail = regionDetail(order.address.address) || order.address.address;
  const items = (order.items || []).filter(item => item?.name);
  const created = fhdTime(order.createdAt);
  const modified = fhdTime(order.paidAt || order.updatedAt || order.createdAt);

  // tradeSeq 是「同一订单的第几次投递」：风火递对同一 merchantId 下的 tradeId 做**永久去重**，
  // 解绑重绑后旧记录成了孤儿，再用同一个 tradeId 推会返回成功但列表里看不到（2026-12-03 实测）。
  // 这种情况下换一个后缀重新投递；回调侧按 `-` 前缀回退，仍能落回同一笔订单。
  const seq = Math.max(0, Number(options.tradeSeq) || 0);
  const tradeId = (seq > 0 ? String(order.id) + '-R' + seq : String(order.id)).slice(0, 31);

  return {
    merchantId: settings.merchantId,
    trade: {
      tradeId,
      type: 1,
      status: fhdTradeStatus(order),
      refundStatus: fhdRefundStatus(order),
      message: text(order.note).slice(0, 250),
      memo: '',
      flag: 0,
      receiverName: text(order.address.name).slice(0, 30),
      receiverPhone: '',
      receiverMobile: text(order.address.phone).slice(0, 15),
      receiverCountry: '中国',
      receiverProvince: region.province,
      receiverCity: region.city || region.province,
      receiverArea: region.area,
      receiverTown: '',
      receiverAddress: detail.slice(0, 120),
      receiverZip: '',
      created,
      modified,
      orders: items.map((item, index) => {
        const unitYuan = Number(item.unitCents || 0) / S;
        return {
          orderId: (String(order.id) + '-' + pad(index + 1)).slice(0, 31),
          itemCode: itemCode(item.productId || item.skuId, index),
          itemName: text(item.name).slice(0, 120),
          itemSkuCode: text(item.skuId).slice(0, 60),
          itemSkuName: text(item.skuName).slice(0, 120),
          itemImg: absoluteAsset(store, item.image),
          itemPrice: Math.round(unitYuan * 100) / 100,
          itemCount: Number(item.quantity) || 1,
          payment: Math.round(unitYuan * (Number(item.quantity) || 1) * 100) / 100,
          weight: Math.round(Number(item.weight || 0.5) * 100) / 100
        };
      })
    }
  };
}

/**
 * 推送订单到风火递（幂等：同一订单同一状态重复点只推一次，除非 force）。
 * 推送成功后订单上记 fhd 快照，后台据此显示「已推送 / 待打单」。
 */
export async function pushOrderToFhd(store, orderId, input = {}, actor = {}) {
  // 岗位账号（供应链/仓储/运营）与商家管理员也要能推单：订单归属与模块权限已在
  // server.mjs 的 /api/admin/orders 通道校验过，这里认 ordersOperator 标记。
  // 2026-12-11 修：此前只认 role==='admin'，商家点「发货」直接 401「请登录平台后台」，
  // 前端把 401 当会话失效 → 弹回登录页，表现就是「点发货就跳出登录框、登进去还是发不出去」。
  if (actor.role !== 'admin' && actor.ordersOperator !== true) fail('请登录平台后台', 401);
  const order = store.order(orderId);
  if (!order) fail('订单不存在', 404);
  // 供应链代发单：货在全境云仓里，面单由供应商出，我们没有可打的东西。
  // 推过去只会在风火递「待打印」列表里堆成死单（2026-12-06 实测积压 5 笔），必须挡住。
  if (isSupplierOrder(store, order)) fail('供应链代发订单由供应链平台直发，这边不用发货', 409);
  const settings = fhdSettings(store);
  // reissue = 换新 tradeId 重新投递（解绑重绑后旧 tradeId 被风火递当成重复丢弃时用）
  const tradeSeq = input.reissue ? Number(order.fhd?.tradeSeq || 0) + 1 : Number(order.fhd?.tradeSeq || 0);
  const payload = buildFhdTrade(store, order, settings, { tradeSeq });
  const targetStatus = payload.trade.status;
  const targetRefundStatus = payload.trade.refundStatus;

  // 幂等键必须同时看两个字段：订单状态没变但退款状态变了（待发货 → 退款中）也必须重推，
  // 否则风火递端还挂着这笔单，仓库照常打单发货，货出去了钱又退了。
  if (!input.force && !input.reissue && order.fhd?.pushedAt
    && Number(order.fhd.status) === targetStatus
    && Number(order.fhd.refundStatus || 0) === targetRefundStatus) {
    return { ok: true, skipped: true, pushedAt: order.fhd.pushedAt, status: targetStatus, message: '该订单已按当前状态推送过，无需重复推送' };
  }

  await client().pushTrade(payload);

  const snapshot = {
    tradeId: payload.trade.tradeId,
    tradeSeq,
    merchantId: settings.merchantId,
    status: targetStatus,
    refundStatus: targetRefundStatus,
    pushedAt: new Date().toISOString(),
    pushedBy: text(actor.subject) || 'admin',
    waybillCode: text(order.fhd?.waybillCode),
    carrierName: text(order.fhd?.carrierName)
  };
  // 订单在独立表里（entities 之外），必须走 saveOrder，put 会静默写进另一张表
  store.saveOrder({ ...store.order(order.id), fhd: snapshot });
  store.audit(actor.subject || 'admin', '推送风火递打单：' + order.id + '（status=' + targetStatus + '）', 'orders/' + order.id);
  return { ok: true, skipped: false, ...snapshot, message: '已推送到风火递，请在风火递端打单' };
}

/**
 * 退款状态对账（定时任务每轮跑）：把「已推送过风火递、但状态变了的订单」重推一次。
 *
 * 依据《常见对接疑惑》第一条：订单已推送生成后商城退款，必须**再推一次**把
 * refundStatus 改成 1（退款中）/ 2（退款成功），风火递的待发货列表才会隐藏这笔单；
 * 客人后悔取消退款时再改回 3（退款关闭），订单恢复显示。
 *
 * 不做这一步的后果很具体：客户已经申请退款，风火递端仍挂着这笔待发货单，
 * 仓库照常打单发货 —— 货出去了，钱也退了。
 *
 * 只扫近 90 天（风火递也只收近三个月），且状态一致立刻跳过，正常情况零接口调用。
 */
export async function syncFhdStatuses(store, { limit = 5 } = {}) {
  const result = { checked: 0, synced: 0, failed: 0, errors: [] };
  const settings = fhdSettings(store);
  if (!settings.merchantId || !client().status().enabled) return result;
  const since = Date.now() - 90 * 86400000;

  const pending = store.orders().filter(order => {
    if (!order?.fhd?.pushedAt) return false;
    // 代发单历史上可能被自动推过（2026-12-06 之前没有这道闸），这里不再跟着状态重推
    if (isSupplierOrder(store, order)) return false;
    if (Date.parse(order.fhd.pushedAt) < since) return false;
    if (Number(order.fhd.status) === fhdTradeStatus(order)
      && Number(order.fhd.refundStatus || 0) === fhdRefundStatus(order)) return false;
    // 连续失败 3 次的先冷一小时，避免接口侧报错时每 30 秒烧一次调用次数
    const fails = Number(order.fhd.syncFails || 0);
    return !(fails >= 3 && Date.now() - Date.parse(order.fhd.syncFailedAt || 0) < 3600000);
  }).slice(0, limit);

  for (const order of pending) {
    result.checked++;
    try {
      await pushOrderToFhd(store, order.id, {}, { role: 'admin', subject: 'fhd-auto' });
      result.synced++;
    } catch (error) {
      result.failed++;
      result.errors.push(order.id + '：' + error.message);
      store.saveOrder({
        ...store.order(order.id),
        fhd: { ...store.order(order.id).fhd, syncFails: Number(order.fhd.syncFails || 0) + 1, syncFailedAt: new Date().toISOString() }
      });
    }
  }
  return result;
}

/**
 * 自动推单（定时任务每轮跑，30 秒一次）：把「待发货、还没推过风火递」的订单自动推过去。
 *
 * 为什么必须有这一环：人工点「推送到风火递」不可靠——会员半夜下单，仓库早上才看见，
 * 中间风火递待打印列表是空的；而自动打印的前提是「单已经在风火递里」。
 *
 * 四道闸，任何一道不过就直接返回，不产生接口调用：
 *   1. 通道启用（FHD_PID/PSECRET 配了）；
 *   2. 商户编号填了；
 *   3. 最近一次「检查授权」是 bindStatus=0（没授权推了必失败，还会烧调用次数）；
 *   4. 自动推单开关没被关掉（fhdAutoPush !== false）。
 *
 * 只挑「没推过的」：推过之后的任何状态变化（退款、取消）由 syncFhdStatuses 负责，
 * 两个函数分工不重叠，避免同一单被两条通路反复推。
 */
export async function autoPushPendingOrders(store, { limit = 10 } = {}) {
  const result = { pushed: 0, failed: 0, skipped: false, reason: '', errors: [] };
  const settings = fhdSettings(store);
  if (!client().status().enabled) { result.skipped = true; result.reason = '风火递通道未启用'; return result; }
  if (!settings.merchantId) { result.skipped = true; result.reason = '还没绑定风火递商户编号'; return result; }
  if (settings.bindStatus !== 0) {
    result.skipped = true;
    result.reason = settings.bindStatus === null ? '还没检查过授权状态（先在物流配置点「检查授权」）' : '商户未授权（bindStatus=' + settings.bindStatus + '），先扫码授权';
    return result;
  }
  if (!settings.autoPush) { result.skipped = true; result.reason = '自动推单已关闭'; return result; }

  const pending = pendingPushOrders(store, limit);

  for (const order of pending) {
    try {
      const out = await pushOrderToFhd(store, order.id, {}, { role: 'admin', subject: 'fhd-auto' });
      if (!out.skipped) result.pushed++;
    } catch (error) {
      result.failed++;
      result.errors.push(order.id + '：' + error.message);
      const current = store.order(order.id) || order;
      store.saveOrder({
        ...current,
        fhd: { ...current.fhd, syncFails: Number(current.fhd?.syncFails || 0) + 1, syncFailedAt: new Date().toISOString() }
      });
    }
  }
  return result;
}

/** 待推送的订单：待发货、非自提、没推过、近 90 天、地址完整、没在冷处理期 */
function pendingPushOrders(store, limit) {
  const since = Date.now() - 90 * 86400000;
  return store.orders().filter(order => {
    if (!order || order.state !== 'shipping') return false;      // 只有「待发货」才打单
    if (order.fulfillment === 'pickup') return false;            // 自提不打单
    if (isSupplierOrder(store, order)) return false;             // 供应链代发：供应商发货，我们不打单
    if (order.fhd?.pushedAt) return false;                       // 推过的交给对账函数
    if (Date.parse(order.createdAt) < since) return false;       // 风火递只收近三个月
    if (!order.address?.name || !order.address?.phone || !order.address?.address) return false;
    // 连续失败 3 次的冷一小时（地址非法、单号超限这类错会一直错，别每 30 秒重试）
    const fails = Number(order.fhd?.syncFails || 0);
    if (fails >= 3 && Date.now() - Date.parse(order.fhd?.syncFailedAt || 0) < 3600000) return false;
    return true;
  }).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).slice(0, limit);
}

/**
 * 定时打单：每天到点把「待发货、还没推过风火递」的订单推过去。
 *
 * 为什么需要它：风火递「自动打印」只有「付款后 X 秒/分/小时」这种**延迟阈值**，
 * 最长 2 小时，**没有定时任务**。想让面单第二天 9 点才出，唯一能控的是「什么时候推」——
 * 推过去的瞬间就进它的待发货列表，自动打印任务立刻取号出纸。
 *
 * 配置：`config.fhdPrintAt = 'HH:mm'`（留空/off 关闭），`fhdPrintLastRun` 记当天已跑，
 * 所以到点后每 30 秒的巡检不会重复推。与 autoPush 是两个独立开关：
 *   - autoPush on  → 下单即推（适合 24 小时有人盯打印机）
 *   - fhdPrintAt   → 每天固定时刻批量推（适合白天集中打单）
 */
export async function pushScheduledOrders(store, { now = new Date(), limit = 30 } = {}) {
  const result = { pushed: 0, failed: 0, skipped: false, reason: '', errors: [] };
  const config = store.setting('config') || {};
  const at = text(config.fhdPrintAt);
  if (!at || at === 'off') { result.skipped = true; result.reason = '没设定时打单时间'; return result; }
  const settings = fhdSettings(store);
  if (!client().status().enabled) { result.skipped = true; result.reason = '风火递通道未启用'; return result; }
  if (!settings.merchantId) { result.skipped = true; result.reason = '还没绑定风火递商户编号'; return result; }
  if (settings.bindStatus !== 0) { result.skipped = true; result.reason = '商户未授权，定时打单不推'; return result; }
  const match = /^(\d{1,2}):(\d{2})$/.exec(at);
  if (!match) { result.skipped = true; result.reason = '定时打单时间格式应为 HH:mm'; return result; }
  const [hour, minute] = [Number(match[1]), Number(match[2])];
  const stamp = localDate(now);
  if (text(config.fhdPrintLastRun) === stamp) { result.skipped = true; result.reason = '今天已经打过一轮'; return result; }
  if (now.getHours() * 60 + now.getMinutes() < hour * 60 + minute) { result.skipped = true; result.reason = '还没到打单时间'; return result; }

  const pending = pendingPushOrders(store, limit);
  for (const order of pending) {
    try {
      const out = await pushOrderToFhd(store, order.id, {}, { role: 'admin', subject: 'fhd-schedule' });
      if (!out.skipped) result.pushed++;
    } catch (error) {
      result.failed++;
      result.errors.push(order.id + '：' + error.message);
      const current = store.order(order.id) || order;
      store.saveOrder({
        ...current,
        fhd: { ...current.fhd, syncFails: Number(current.fhd?.syncFails || 0) + 1, syncFailedAt: new Date().toISOString() }
      });
    }
  }
  // 无论推没推成功都记「今天跑过」：失败的单会留着 pushedAt 为空，
  // 由 syncFails 冷处理，改动重试节奏得靠人工，不能每分钟自动重撞。
  store.setting('config', { ...(store.setting('config') || {}), fhdPrintLastRun: stamp });
  result.at = stamp;
  return result;
}

/** 服务器本地日期 YYYY-MM-DD（定时打单按营业地时间算，不用 UTC） */
function localDate(date) {
  const pad = n => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

/** 待自动推送的订单数（后台展示用，只算不推） */
export function pendingAutoPushCount(store) {
  const since = Date.now() - 90 * 86400000;
  return store.orders().filter(order => order?.state === 'shipping'
    && order.fulfillment !== 'pickup'
    && !isSupplierOrder(store, order)     // 代发单由供应商发货，不进待打队列
    && !order.fhd?.pushedAt
    && Date.parse(order.createdAt) >= since
    && order.address?.name && order.address?.phone && order.address?.address).length;
}


function notifyKey(type, payment) {
  if (type === 'tradePrint') return 'fhd-notify-' + type + '-' + (payment.tradeId || '') + '-' + (payment.waybillCode || (payment.waybillCodeList || []).join('_') || '') + '-' + (payment.printTime || '');
  if (type === 'tradeSend') return 'fhd-notify-' + type + '-' + (payment.tradeId || '') + '-' + (payment.waybillCode || (payment.waybillCodeList || []).join('_') || '');
  return 'fhd-notify-' + type + '-' + (payment.orderNo || '') + '-' + (payment.wlbCode || '');
}

/**
 * 单号落库的唯一入口：两条回调（订单通知、发货接口）都走这里。
 *
 * 只用一条路径推进订单状态，是因为「发货」这个动作带的副作用很多——
 * 结算快照、微信发货上报、会员可见物流、待发货提醒关闭——任何一处漏掉都会造成
 * 「后台看着已发货、微信里还是待发货」这种对不上账的状态。
 */
function applyShipmentToOrder(store, { orderNo, waybillCode, carrierName, carrierCode, printed = false }) {
  // 订单号可能被扩展成 `订单号-01`（一单多包）或 `订单号-R2`（换号重投），按前缀回退；
  // 再兜一层「按推送时记下的 tradeId 反查」，防止订单号本身带 `-` 时前缀切错。
  const key = String(orderNo || '');
  const order = store.order(key)
    || store.order(key.split('-')[0])
    || store.orders().find(row => row?.fhd?.tradeId && row.fhd.tradeId === key)
    || null;
  if (!order) return { order: null, applied: false, reason: '订单不存在' };
  if (!waybillCode) return { order, applied: false, reason: '回调里没有单号' };

  let applied = false;
  let reason = '';
  try {
    if (order.state === 'shipping') {
      orderAction(store, order.id, 'ship', { carrier: carrierName || carrierCode || '风火递', trackingNo: waybillCode }, { role: 'admin', subject: 'fhd' });
      applied = true;
    } else if (['receiving', 'commenting', 'completed'].includes(order.state)) {
      reason = '订单已是发货后状态，只记录单号';
    } else {
      reason = '订单当前状态不允许自动发货（' + order.state + '）';
    }
    const fresh = store.order(order.id);
    store.saveOrder({
      ...fresh,
      fhd: {
        ...(fresh.fhd || {}),
        merchantId: fresh.fhd?.merchantId || fhdSettings(store).merchantId,
        status: fhdTradeStatus(fresh),
        waybillCode: waybillCode || fresh.fhd?.waybillCode || '',
        carrierName: carrierName || fresh.fhd?.carrierName || '',
        carrierCode: carrierCode || fresh.fhd?.carrierCode || '',
        printedAt: printed ? new Date().toISOString() : fresh.fhd?.printedAt || '',
        notifiedAt: new Date().toISOString()
      }
    });
  } catch (error) {
    applied = false;
    reason = error.message || '处理失败';
  }
  // 结算单必须跟着「真的发出去」走，而不跟着「谁点的」走：
  // 现在商家后台只有一个「发货」按钮，实际推进状态的是这条回调路径，
  // 只往手动 ship 路由里挂出单会漏掉绝大多数单子（结算单是分账凭证，漏了就对不上账）。
  // queueDeliveryPrints 按「订单+联次+设备」去重，两条路径都走也不会重复出纸。
  if (applied) {
    try {
      afterDelivery(store, order.id, { actor: { role: 'admin', name: '风火递发货' } });
    } catch (error) {
      console.error('风火递发货出单失败：', error.message);
    }
  }
  return { order: store.order(order.id), applied, reason };
}

/**
 * 订单通知回调（订单通知对接文档 2.1/2.2/2.3）。
 * 后台「回调地址」填这个：JSON body + header 里的 pid/timestamp/nonceStr/sign。
 *
 * 设计口径：**验签失败只标记不拒收**——风火递的签名口径存在歧义（body 参与签名的取串方式未给样例），
 * 一律回 code=0 避免对方无限重试；但 verified=false 会落在通知日志里，异常时可回溯。
 * 真正的安全阀是「只认订单号 + 只做发货这一件事」，伪造通知最多把某个订单标成已发货。
 */
export function handleFhdNotify(store, rawBody, headers = {}) {
  let body = null;
  try { body = JSON.parse(rawBody || '{}'); } catch { body = null; }
  if (!body || typeof body !== 'object') return { code: 1, message: 'invalid json' };

  const check = client().verifyNotify(headers, rawBody);
  const type = text(body.type);
  const payment = body.message && typeof body.message === 'object' ? body.message : body;
  const key = notifyKey(type, payment);

  const existing = store.get('fhdNotifies', key);
  if (existing && !existing.deleted) {
    store.put('fhdNotifies', key, { ...existing, lastSeenAt: new Date().toISOString(), seenCount: Number(existing.seenCount || 1) + 1 });
    return { code: 0, message: 'ok(duplicate)' };
  }

  // sendOrder 通知把 orderNo 放在 body 顶层（2.3），tradePrint/tradeSend 放在 message.tradeId
  const orderNo = text(payment.tradeId || payment.orderNo || body.orderNo);
  const waybillCode = text(payment.waybillCode || payment.wlbCode || (Array.isArray(payment.waybillCodeList) ? payment.waybillCodeList[0] : ''));
  const carrierName = text(payment.cpName);
  const carrierCode = text(payment.cpCode);

  const result = applyShipmentToOrder(store, {
    orderNo, waybillCode, carrierName, carrierCode, printed: type === 'tradePrint'
  });

  store.put('fhdNotifies', key, {
    at: new Date().toISOString(),
    channel: 'notify',
    type,
    verified: check.verified === true,
    verifyReason: check.reason || '',
    tradeId: text(payment.tradeId),
    orderNo,
    orderId: result.order?.id || '',
    waybillCode,
    cpCode: carrierCode,
    cpName: carrierName,
    applied: result.applied,
    reason: result.reason,
    payload: rawBody.slice(0, 4000)
  });

  if (!result.order) return { code: 0, message: 'ok(order-not-found)' };
  if (!waybillCode) return { code: 0, message: 'ok(no-waybill)' };
  return { code: 0, message: result.applied ? 'ok' : 'ok(recorded)' };
}

/**
 * 发货回调（订单发货接口对接文档 1.3/1.4）。
 * 后台「发货回调地址」填这个：**表单提交**（application/x-www-form-urlencoded），
 * 字段 pid/time/nonceStr/params/sign，签名规则与调接口时完全一致。
 * 返回 {success, errorCode, errorMsg} —— 这是风火递在问「这一单能不能确认发货」，
 * 回 success=false 它会把订单留在待发货并重试。
 */
export function handleFhdShipping(store, rawBody, headers = {}) {
  const form = new URLSearchParams(String(rawBody || ''));
  const pid = text(form.get('pid'));
  const time = text(form.get('time'));
  const nonceStr = text(form.get('nonceStr') || form.get('noncestr'));
  const paramsRaw = text(form.get('params'));
  const sign = text(form.get('sign'));
  const reject = (errorCode, errorMsg) => ({ success: false, errorCode, errorMsg });

  if (!pid || !time || !nonceStr || !sign || !paramsRaw) return reject('1000', '公共参数不完整');

  const check = client().verifySignedParams({ pid, time, nonceStr, params: paramsRaw, sign });
  if (check.reason === 'not-configured') return reject('1002', '服务端未配置密钥');
  if (!check.verified) return reject('1000', '签名校验失败：' + check.reason);

  let payload = null;
  try { payload = JSON.parse(paramsRaw); } catch { payload = null; }
  if (!payload || typeof payload !== 'object') return reject('1001', 'params 不是合法 JSON');

  const orderNo = text(payload.tradeId || payload.orderNo || (Array.isArray(payload.orderIdList) ? payload.orderIdList[0] : ''));
  const waybillCode = text(payload.waybillCode || (Array.isArray(payload.waybillCodeList) ? payload.waybillCodeList[0] : ''));
  if (!orderNo) return reject('1001', 'tradeId 不能为空');
  if (!waybillCode) return reject('1001', 'waybillCode 不能为空');

  const key = 'fhd-shipping-' + orderNo + '-' + waybillCode;
  if (store.get('fhdNotifies', key)) {
    return { success: true, errorCode: '', errorMsg: '' };
  }

  const result = applyShipmentToOrder(store, {
    orderNo, waybillCode, carrierName: text(payload.cpName), carrierCode: text(payload.cpCode), printed: false
  });

  store.put('fhdNotifies', key, {
    at: new Date().toISOString(),
    channel: 'shipping',
    type: 'shippingApi',
    verified: true,
    tradeId: text(payload.tradeId),
    orderNo,
    orderId: result.order?.id || '',
    waybillCode,
    cpCode: text(payload.cpCode),
    cpName: text(payload.cpName),
    applied: result.applied,
    reason: result.reason,
    payload: paramsRaw.slice(0, 4000)
  });

  // 订单不存在也要回 success：否则风火递会一直重试一条我们永远处理不了的单
  if (!result.order) return { success: true, errorCode: '', errorMsg: '' };
  return { success: true, errorCode: '', errorMsg: '' };
}

export function fhdPanel(store, { limit = 20 } = {}) {
  const view = fhdView(store);
  const settings = fhdSettings(store);
  const rows = store.all('fhdNotifies')
    .filter(row => !row.deleted)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, limit)
    .map(row => ({
      at: row.at, type: row.type, verified: row.verified === true, applied: row.applied === true,
      orderId: row.orderId || row.orderNo || '', waybillCode: row.waybillCode || '', carrier: row.cpName || '', reason: row.reason || ''
    }));
  return {
    ...view,
    autoPush: {
      on: settings.autoPush,
      // 三态：null=还没检查过授权；0=已授权可自动推；其它=未授权
      bindStatus: settings.bindStatus,
      checkedAt: settings.bindCheckedAt,
      pending: pendingAutoPushCount(store),
      hint: !settings.autoPush ? '自动推单已被关掉'
        : settings.bindStatus === null ? '先点「检查授权」，确认 bindStatus=0 后自动推单才会跑'
          : settings.bindStatus !== 0 ? '商户未授权，自动推单暂停中'
            : '已开启：新订单进入待发货后 30 秒内自动推送到风火递'
    },
    notifies: rows
  };
}
