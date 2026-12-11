/**
 * 核销出单调度（P3）
 *
 * 职责：核销成功后决定「哪台机器出哪一联」，生成打印任务，异步下发，失败退避重试。
 *
 * 路由口径（见 docs/2026-11-04-核销小票打印设计.md 第三节）：
 *   门店订单核销   → 该门店机出客户联，总台收银台出存根联
 *   门店型自提核销 → 该门店机出客户联，总台收银台出存根联
 *   总仓自提核销   → 总台收银台出客户联，仓库出存根联
 *
 * 设计原则：
 * 1. 打印是附属动作。任何异常都在这里吞掉，绝不冒泡到已提交的核销响应上；
 * 2. 同一订单同一联次只自动打一次（dedupeKey = orderId + copy + deviceId）；
 * 3. 云打印未配置时任务照建、状态留 pending，配置好即可补发，不丢单；
 * 4. 失败最多 3 次，任务 15 分钟过期，过期转 expired 等人工补打。
 */
import { createFeieClient, feieConfigFromEnv } from './feie-client.mjs';
import { devicePrintOptions, printJobKey } from './print-devices.mjs';
import { offlineTicketModel, pickupTicketModel, renderTicket } from './print-ticket.mjs';
import { renderShippingSheet, renderSettlementSheet } from './print-delivery-ticket.mjs';
import { renderSettlementTicket } from './settlement-ticket.mjs';
import { renderStockSheet, renderCancelSheet, renderReturnSheet, stockPartyOf } from './print-stock-ticket.mjs';

/** 核销后 15 分钟内未出纸即失效，避免总台离线时任务无限积压 */
export const printJobTtlMs = 15 * 60 * 1000;
/** 自动重试上限；超过转 failed，由后台补打 */
export const printJobMaxAttempts = 3;
/** 两次重试的最小间隔，避免一台离线机把 30 秒巡检打成高频请求 */
export const printJobRetryGapMs = 60 * 1000;
/** 下发后多久回查飞鹅打印结果 */
export const printJobPollAfterMs = 30 * 1000;

/**
 * 配送单（备货 / 取消 / 退货 / 结算）的任务有效期：24 小时。
 *
 * 核销小票是「当场给客户的凭证」，迟到打出来没意义，15 分钟作废；
 * 配送单是「仓库今天要拣的货」，晚上打单机断电、第二天上午开机是常态，
 * 15 分钟的窗口必然漏单。24 小时覆盖一次完整夜间中断，还能挡住隔天补打的噪音。
 * 这个值同时作为 expired 传给飞鹅，云端队列也按它保留任务——
 * 机器一开机就会把昨晚积压的单一次吐出来，不需要人工点补打。
 */
export const deliveryJobTtlMs = 24 * 60 * 60 * 1000;
/** 配送单重试间隔：机器离线时每 10 分钟试一次，一直试到有效期结束（不按次数判死） */
export const deliveryRetryGapMs = 10 * 60 * 1000;
/** 算「配送单」的票面：时效以天计，不走核销小票那套 15 分钟/3 次的策略 */
export const deliveryCopyKinds = ['stock', 'stock-cancel', 'stock-return', 'settlement', 'shipping'];
const isDeliveryCopy = copy => deliveryCopyKinds.includes(String(copy || ''));

const iso = ms => new Date(ms).toISOString();
const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max);

const orderOf = (store, orderType, orderId) => orderType === 'offline'
  ? store.get('offlineOrders', orderId)
  : store.order(orderId);

/**
 * 解析核销场景 → 需要出哪几份、各由什么角色出。
 * 返回 targets 里带 role/storeId，具体设备由 pickDevice 解析；
 * 解析不到设备时进 missing，只记录不报错（没铺机也不该拦核销）。
 */
export function printRoute(store, orderType, order) {
  if (!order) return { scene: '', targets: [], missing: ['订单不存在'] };
  if (orderType === 'offline') {
    return {
      scene: '门店订单核销',
      point: { type: 'store', storeId: order.storeId || '' },
      targets: [
        // 门店机没铺时退回总台机代打：一台机的店也要给客户出客户联，不能因为没独立门店机就只剩存根联
        { copy: 'customer', role: 'store', storeId: order.storeId || '', label: '门店客户联', fallback: ['counter'] },
        { copy: 'stub', role: 'counter', storeId: '', label: '总台存根联' },
      ],
      missing: [],
    };
  }
  // 自提：以核销那一刻记录的自提点为准，不看订单上的「可选提货点」
  const point = order.pickupReceipt?.point || order.pickup || {};
  const type = point.type === 'warehouse' ? 'warehouse' : 'store';
  if (type === 'warehouse') {
    return {
      scene: '总仓自提核销',
      point: { type, storeId: point.storeId || '', name: point.name || '' },
      targets: [
        { copy: 'customer', role: 'counter', storeId: '', label: '总台客户联' },
        // 没铺仓库机时由总台机出存根联：2026-12-03 起要求「总仓=总店」，核销必出客户联 + 存根联两张
        { copy: 'stub', role: 'warehouse', storeId: '', label: '仓库存根联', fallback: ['counter'] },
      ],
      missing: [],
    };
  }
  return {
    scene: '门店自提核销',
    point: { type, storeId: point.storeId || '', name: point.name || '' },
    targets: [
      { copy: 'customer', role: 'store', storeId: point.storeId || '', label: '门店客户联', fallback: ['counter'] },
      { copy: 'stub', role: 'counter', storeId: '', label: '总台存根联' },
    ],
    missing: [],
  };
}

/**
 * 按角色挑设备：门店机必须匹配门店；总台/仓库优先匹配门店，再退到任意一台。
 *
 * fallbacks 用于「只铺了一台机」的小店：指定角色没机时按顺序退到其它角色，
 * 保证核销照样出纸（例如只有总台机时，仓库存根联、门店客户联都由它代打）。
 * 退的时候一律不带 storeId —— 不能因为缺门店机就拿别家店的门店机顶替。
 */
export function pickDevice(store, role, storeId = '', fallbacks = []) {
  const live = () => store.all('printDevices').filter(row => row.status !== 'removed' && row.status !== 'hidden');
  const byRole = (wanted, wantedStoreId) => {
    const rows = live().filter(row => row.role === wanted);
    if (!rows.length) return null;
    if (wantedStoreId) {
      const matched = rows.find(row => row.storeId === wantedStoreId);
      if (matched) return matched;
      if (wanted === 'store') return null; // 门店机绑错门店等于没机，不能拿别家店的机器出票
    }
    return rows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'))[0];
  };
  const direct = byRole(role, storeId);
  if (direct) return direct;
  for (const fallbackRole of fallbacks) {
    const row = byRole(fallbackRole, '');
    if (row) return row;
  }
  return null;
}

// 一个订单可以有多种票面：核销出客户联/存根联，发货出发货单/结算单，
// 配送流程还多三张：备货单（付款满 N 分钟出）、取消单、退货单
export const printCopyNames = {
  customer: '客户联', stub: '存根联', shipping: '发货单', settlement: '结算单',
  stock: '备货单', 'stock-cancel': '取消单', 'stock-return': '退货单',
};

export function printJobView(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.orderId,
    orderType: row.orderType,
    copy: row.copy,
    copyName: printCopyNames[row.copy] || row.copy,
    deviceId: row.deviceId,
    deviceName: row.deviceName || '',
    deviceRole: row.deviceRole,
    sn: row.sn || '',
    status: row.status,
    statusName: ({ pending: '待下发', sent: '已下发', printed: '已打印', failed: '下发失败', expired: '已失效', skipped: '未出单', void: '已作废' })[row.status] || row.status,
    providerTaskId: row.providerTaskId || '',
    attempts: row.attempts || 0,
    error: row.error || '',
    reprint: Boolean(row.reprint),
    printSeq: row.printSeq || 1,
    bytes: row.bytes || 0,
    issuedBy: row.issuedBy || '',
    createdAt: row.createdAt || '',
    sentAt: row.sentAt || '',
    printedAt: row.printedAt || '',
    expiresAt: row.expiresAt || '',
    version: row.version,
  };
}

export function printJobsOf(store, { orderId = '', status = '', limit = 200 } = {}) {
  return store.all('printJobs')
    .filter(row => (!orderId || row.orderId === orderId) && (!status || row.status === status))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, Math.max(1, Math.min(500, Number(limit) || 200)))
    .map(printJobView);
}

/**
 * 核销后建任务（幂等）。在核销事务提交后调用。
 * 返回 { jobs, route }，jobs 只含本次新建的，重复调用返回空数组。
 */
export function queueRedemptionPrints(store, orderType, orderId, options = {}) {
  const at = options.now || Date.now();
  const order = orderOf(store, orderType, orderId);
  const route = printRoute(store, orderType, order);
  if (!order) return { jobs: [], route };
  const actor = options.actor;
  const issuedBy = actor ? [actor.role === 'admin' ? '平台后台' : '店员', actor.name || actor.subject || ''].filter(Boolean).join(' · ') : '';

  const created = store.transaction(() => {
    const out = [];
    for (const target of route.targets) {
      const device = pickDevice(store, target.role, target.storeId, target.fallback || []);
      if (!device) { route.missing.push(target.label + '：没有可用的' + (target.role === 'store' ? '门店打印机' : target.role === 'warehouse' ? '仓库打印机' : '总台打印机')); continue; }
      // 退回别角色代打时留个记号，后台排查「为什么这张纸从总台机出来」时不用猜
      const substitutedFrom = device.role === target.role ? '' : target.role;
      const dedupeKey = printJobKey({ orderId, copy: target.copy, deviceId: device.id });
      if (store.all('printJobs').some(row => row.dedupeKey === dedupeKey)) continue;
      out.push(store.put('printJobs', store.id('printjob-'), {
        orderId,
        orderType,
        copy: target.copy,
        deviceId: device.id,
        deviceName: device.name,
        deviceRole: device.role,
        substitutedFrom,
        sn: device.sn,
        dedupeKey,
        status: 'pending',
        providerTaskId: '',
        attempts: 0,
        error: '',
        reprint: false,
        printSeq: 1,
        bytes: 0,
        scene: route.scene,
        issuedBy,
        createdAt: iso(at),
        sentAt: '',
        printedAt: '',
        nextAttemptAt: '',
        expiresAt: iso(at + printJobTtlMs),
        source: 'local',
      }));
    }
    return out;
  });
  return { jobs: created, route };
}

/**
 * 建一条「套餐权益结算凭条」打印任务。
 *
 * 不设 dedupeKey：结算凭条允许补打（合作方把纸弄丢、签字写错都要重出），
 * 每次点打印就是一次真实出纸，防连点交给前端按钮置灰。
 * 任务仍然走队列：机器离线时留在 pending 由巡检补发，比同步调用失败后不知所踪好。
 */
export function queueSettlementPrint(store, settlement, options = {}) {
  if (!settlement?.id) throw Object.assign(new Error('结算单不存在'), { status: 404 });
  const device = options.deviceId ? store.get('printDevices', options.deviceId) : pickDevice(store, 'counter');
  if (!device || device.status !== 'normal') throw Object.assign(new Error('没有可用的结算凭条打印机，请先在「打印设备」里配一台总台机'), { status: 409 });
  const at = options.now || Date.now();
  const actor = options.actor;
  const issuedBy = actor ? [actor.role === 'admin' ? '平台后台' : '店员', actor.name || actor.subject || ''].filter(Boolean).join(' · ') : '';
  return store.put('printJobs', store.id('printjob-'), {
    orderId: '',
    orderType: 'package-settlement',
    copy: 'package-settlement',
    scene: 'package-settlement',
    settlementId: settlement.id,
    settlementNo: settlement.no || '',
    copies: Math.max(1, Math.min(3, Number(options.copies) || 1)),
    includeLines: Boolean(options.includeLines),
    deviceId: device.id,
    deviceName: device.name,
    deviceRole: device.role,
    sn: device.sn,
    dedupeKey: '',
    status: 'pending',
    providerTaskId: '',
    attempts: 0,
    error: '',
    reprint: false,
    printSeq: 1,
    bytes: 0,
    issuedBy,
    createdAt: iso(at),
    sentAt: '',
    printedAt: '',
    nextAttemptAt: '',
    expiresAt: iso(at + printJobTtlMs),
    source: 'local',
  });
}

/** 补打：同一联次再开一条 reprint 任务，printSeq 递增，票面页脚会印「第 N 次打印」 */
export function queueReprint(store, jobOrId, actor, options = {}) {
  const job = typeof jobOrId === 'string' ? store.get('printJobs', jobOrId) : jobOrId;
  if (!job) return null;
  const at = options.now || Date.now();
  const history = store.all('printJobs').filter(row => row.orderId === job.orderId && row.copy === job.copy && row.deviceId === job.deviceId);
  const printSeq = history.reduce((max, row) => Math.max(max, Number(row.printSeq) || 1), 1) + 1;
  return store.put('printJobs', store.id('printjob-'), {
    ...job,
    id: undefined,
    dedupeKey: printJobKey({ orderId: job.orderId, copy: job.copy, deviceId: job.deviceId, reprint: true, seq: printSeq }),
    status: 'pending',
    providerTaskId: '',
    attempts: 0,
    error: '',
    reprint: true,
    printSeq,
    issuedBy: actor ? [actor.role === 'admin' ? '平台后台' : '店员', actor.name || actor.subject || ''].filter(Boolean).join(' · ') : job.issuedBy,
    createdAt: iso(at),
    sentAt: '',
    printedAt: '',
    nextAttemptAt: '',
    expiresAt: iso(at + (isDeliveryCopy(job.copy) ? deliveryJobTtlMs : printJobTtlMs)),
    version: undefined,
  });
}

function renderJob(store, job, options = {}) {
  // 套餐结算凭条不是订单：没有 orderId 可查，票面直接由结算单渲染。
  // 放在取订单之前，否则会先被「订单不存在」挡回去。
  if (job.scene === 'package-settlement') {
    const settlement = store.get('packageSettlements', job.settlementId);
    if (!settlement) return { error: '结算单不存在' };
    const device = store.get('printDevices', job.deviceId);
    if (!device || device.status === 'removed') return { error: '打印机已删除' };
    const { content } = renderSettlementTicket(settlement, { ...devicePrintOptions(device), copies: job.copies || 1, includeLines: Boolean(job.includeLines) });
    return { order: null, device, content };
  }
  const order = orderOf(store, job.orderType, job.orderId);
  if (!order) return { error: '订单不存在' };
  const device = store.get('printDevices', job.deviceId);
  if (!device || device.status === 'removed') return { error: '打印机已删除' };
  const printOptions = { ...devicePrintOptions(device), printSeq: job.printSeq, printedText: options.printedText };
  // 配送单是自己的票面（发货单 / 结算单），不走核销小票那套 model
  if (job.copy === 'shipping') return { order, device, content: renderShippingSheet(order, printOptions).content };
  if (job.copy === 'settlement') return { order, device, content: renderSettlementSheet(order, printOptions).content };
  // 备货/取消/退货三张：票面数字来自订单快照 + 售后单快照，渲染时不再查价
  if (job.copy === 'stock') {
    return {
      order,
      device,
      content: renderStockSheet(store, order, { ...printOptions, delayMinutes: job.delayMinutes, issueNo: job.issueNo }).content,
    };
  }
  if (job.copy === 'stock-cancel') {
    const refund = job.refundId ? store.get('refunds', job.refundId) : null;
    return {
      order,
      device,
      content: renderCancelSheet(store, order, refund, {
        ...printOptions,
        issueNo: job.issueNo,
        originalIssued: Boolean(job.originalIssued),
        originalIssueNo: job.originalIssueNo || '',
      }).content,
    };
  }
  if (job.copy === 'stock-return') {
    const refund = job.refundId ? store.get('refunds', job.refundId) : null;
    return {
      order,
      device,
      content: renderReturnSheet(store, order, refund, { ...printOptions, issueNo: job.issueNo }).content,
    };
  }
  const model = job.orderType === 'offline' ? offlineTicketModel(store, order) : pickupTicketModel(store, order);
  const { content } = renderTicket(model, job.copy, printOptions);
  return { order, device, content };
}

/** 下发一条任务。成功 status=sent，失败按次数退避；不抛异常，结果返回到返回值的 ok 字段 */
export async function dispatchPrintJob(store, jobInput, { client, now = Date.now() } = {}) {
  const job = typeof jobInput === 'string' ? store.get('printJobs', jobInput) : jobInput;
  if (!job) return { ok: false, skipped: true, reason: '任务不存在' };
  if (!['pending', 'failed'].includes(job.status)) return { ok: false, skipped: true, reason: '任务状态不可下发' };

  if (!client?.enabled) {
    // 未配置不是失败：任务留在 pending，等 .env 补齐后由巡检自动补发，不消耗重试次数
    store.put('printJobs', job.id, { ...job, status: 'pending', error: '云打印未配置（缺 FHBOSS_FEIE_USER / UKEY）' }, job.version);
    return { ok: false, skipped: true, reason: '云打印未配置' };
  }

  const rendered = renderJob(store, job);
  if (rendered.error) return failJob(store, job, rendered.error, now);

  const expired = Math.floor(new Date(job.expiresAt).getTime() / 1000);
  try {
    const result = await client.printMsg({
      sn: rendered.device.sn,
      content: rendered.content,
      times: 1,
      ...(Number.isFinite(expired) ? { expired } : {}),
    });
    const latest = store.get('printJobs', job.id) || job;
    store.put('printJobs', job.id, {
      ...latest,
      status: 'sent',
      providerTaskId: String(result?.taskId || ''),
      attempts: (job.attempts || 0) + 1,
      error: '',
      bytes: Buffer.byteLength(rendered.content, 'utf8'),
      scene: latest.scene,
      sentAt: iso(now),
      nextAttemptAt: '',
    }, latest.version);
    return { ok: true, taskId: String(result?.taskId || ''), bytes: Buffer.byteLength(rendered.content, 'utf8') };
  } catch (error) {
    return failJob(store, job, String(error?.message || error).slice(0, 300), now, error);
  }
}

function failJob(store, job, message, now, error = null) {
  const latest = store.get('printJobs', job.id) || job;
  const attempts = (job.attempts || 0) + 1;
  const expireAt = new Date(job.expiresAt).getTime();
  // 配送单不按次数判死：机器整晚离线也要继续等，只在 TTL 到期时转 failed
  const delivery = isDeliveryCopy(job.copy);
  const maxAttempts = delivery ? Number.POSITIVE_INFINITY : printJobMaxAttempts;
  const gap = delivery ? deliveryRetryGapMs : printJobRetryGapMs;
  const dead = attempts >= maxAttempts || (Number.isFinite(expireAt) && now >= expireAt);
  store.put('printJobs', job.id, {
    ...latest,
    status: dead ? 'failed' : 'pending',
    attempts,
    error: clean(message, 300),
    nextAttemptAt: dead ? '' : iso(now + gap),
  }, latest.version);
  return { ok: false, error: message, retryable: !dead, attempts, reason: error?.ret };
}

/**
 * 巡检：补发到期任务 + 回查已下发任务的打印结果。
 * 由 server.mjs 的 30 秒定时器调用；也供后台「立即重试」与测试直接调用。
 *
 * **必须单飞**：核销时 afterRedemption 立刻来一轮，30 秒定时器也可能同时进来，
 * 两边都读到 status=pending 就会各发一次 printMsg —— 同一张单出两套纸，
 * 面单小票是要给客户的凭证，重复出纸比延迟出纸难解释得多。
 */
let flushing = null;
export async function flushPrintQueue(store, options = {}) {
  if (flushing) return flushing;
  flushing = (async () => {
    try {
      return await runFlush(store, options);
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

async function runFlush(store, { client = createFeieClient(feieConfigFromEnv()), now = Date.now(), limit = 20 } = {}) {
  const summary = { sent: 0, failed: 0, skipped: 0, printed: 0, expired: 0 };
  // 未配置 USER/UKEY 时直接返回：任务留着待发，不写错误、不消耗重试次数，
  // 否则 30 秒一跳会把每张单的错误信息刷成同一条噪音。
  if (!client?.enabled) {
    summary.skipped = store.all('printJobs').filter(row => ['pending', 'failed'].includes(row.status)).length;
    return summary;
  }
  const open = store.all('printJobs').filter(row => ['pending', 'failed'].includes(row.status));
  let handled = 0;
  for (const job of open) {
    if (handled >= Math.max(1, limit)) break;
    const expireAt = new Date(job.expiresAt).getTime();
    // 超过 15 分钟还没出纸：不再重试，转 expired 让后台按「未出单」处理
    if (Number.isFinite(expireAt) && now >= expireAt) {
      const latest = store.get('printJobs', job.id);
      if (latest) store.put('printJobs', job.id, { ...latest, status: 'expired' }, latest.version);
      summary.expired++;
      continue;
    }
    if ((job.attempts || 0) >= (isDeliveryCopy(job.copy) ? Number.POSITIVE_INFINITY : printJobMaxAttempts)) continue;
    const next = job.nextAttemptAt ? new Date(job.nextAttemptAt).getTime() : 0;
    if (next && now < next) continue;
    handled++;
    const result = await dispatchPrintJob(store, job, { client, now });
    if (result.ok) summary.sent++;
    else if (result.skipped) summary.skipped++;
    else summary.failed++;
  }

  // 回查：飞鹅确认打印成功才落到 printed，避免「已下发」被当成「已出纸」
  if (typeof client?.orderState === 'function') {
    const waiting = store.all('printJobs')
      .filter(row => row.status === 'sent' && row.providerTaskId && now - new Date(row.sentAt || row.createdAt).getTime() >= printJobPollAfterMs)
      .slice(0, 10);
    for (const job of waiting) {
      try {
        const state = await client.orderState(job.providerTaskId);
        if (!state?.printed) continue;
        const latest = store.get('printJobs', job.id);
        if (!latest) continue;
        store.put('printJobs', job.id, { ...latest, status: 'printed', printedAt: iso(now) }, latest.version);
        summary.printed++;
      } catch { /* 回查失败不影响任务本身，下一轮再查 */ }
    }
  }
  return summary;
}

/**
 * 核销成功后的统一入口。
 * 同步建任务（事务内），下发放到微任务里，绝不给核销响应增加等待；
 * 整个函数不会抛异常 —— 调用点已经写好响应，这里再抛就会变成「响应已发送」的次生错误。
 */
export function afterRedemption(store, orderType, orderId, options = {}) {
  let created = [];
  try {
    created = queueRedemptionPrints(store, orderType, orderId, options).jobs;
  } catch (error) {
    console.error('核销出单建任务失败：', error.message);
    return [];
  }
  if (!created.length) return [];
  const client = options.client || createFeieClient(feieConfigFromEnv());
  setImmediate(() => {
    flushPrintQueue(store, { client, limit: created.length }).catch(error => console.error('核销出单下发失败：', error.message));
  });
  return created;
}

/**
 * 配送单路由：两张纸都出在「发货方」自己的机器上。
 *
 * 与核销小票的口径不同，别混用：
 *   核销 —— 客户在谁店里提货，谁出票（门店机客户联 + 总台存根联）
 *   发货 —— 谁把货发出去，谁出票（发货方的门店机 / 仓库机 / 总台机）
 * 订单归属到具体商家门店时优先那家店的机器；没铺门店机就退仓库，再退总台，
 * 这样商家还没装机时单子不至于打不出来。
 */
export function pickDeliveryDevice(store, storeId = '') {
  return (storeId ? pickDevice(store, 'store', storeId) : null)
    || pickDevice(store, 'delivery')
    || pickDevice(store, 'warehouse')
    || pickDevice(store, 'counter');
}

export function deliveryRoute(store, order) {
  if (!order) return { scene: '', device: null, missing: ['订单不存在'] };
  const merchant = order.deliverySettlement?.merchant || {};
  const device = pickDeliveryDevice(store, merchant.storeId || '');
  const scene = '配送发货（' + (merchant.name || '平台直营') + '）';
  return device
    ? { scene, device, missing: [] }
    : { scene, device: null, missing: ['没有可用的打印机（门店机 / 仓库机 / 总台机均未铺）'] };
}

/**
 * 发货时出哪几张纸。当前只出结算单：
 *   - 备货单：付款满 N 分钟（默认 10）由巡检出，是仓库拣货的依据；
 *   - 结算单：这单的商家分账凭证，付款/发货时出；
 *   - 发货单：曾经也出，但内容和备货单高度重复，2026-12-06 起停出。
 * 想恢复发货单，把 'shipping' 加回这个数组即可（渲染与补打链路都还在）。
 */
export const deliveryCopies = ['settlement'];

/**
 * 发货后建任务（幂等）：按 deliveryCopies 建任务，出在一台机器上。
 * 返回 { jobs, route }，jobs 只含本次新建的。
 */
export function queueDeliveryPrints(store, orderId, options = {}) {
  const at = options.now || Date.now();
  const order = orderOf(store, 'mall', orderId);
  const route = deliveryRoute(store, order);
  if (!order) return { jobs: [], route };
  // 自提单核销时出提货凭证，不产生配送单；这里的判断是给「手动补打」这类入口兜底的
  if (order.fulfillment === 'pickup') return { jobs: [], route: { ...route, missing: ['自提订单不出配送单'] } };
  if (!route.device) {
    // 没铺机器不是业务错误（发货照常提交），但必须留痕：
    // 否则老板会以为"系统没打单"，事后查不到是没机器还是打失败了。
    try { store.audit('system', '未出配送单：' + route.missing.join('；'), orderId); } catch { /* 审计失败不影响发货 */ }
    return { jobs: [], route };
  }
  const actor = options.actor;
  const issuedBy = actor ? [actor.role === 'admin' ? '平台后台' : '店员', actor.name || actor.subject || ''].filter(Boolean).join(' · ') : '';

  const created = store.transaction(() => {
    const out = [];
    // 只出结算单：备货单在付款满 10 分钟时已经出过一张（含发货方、商品明细、件数），
    // 发货时再出「发货单」纯属重复，仓库拿两张内容一样的纸对单反而乱（2026-12-06 定）。
    for (const copy of deliveryCopies) {
      const dedupeKey = printJobKey({ orderId, copy, deviceId: route.device.id });
      if (store.all('printJobs').some(row => row.dedupeKey === dedupeKey)) continue;
      out.push(store.put('printJobs', store.id('printjob-'), {
        orderId,
        orderType: 'mall',
        copy,
        deviceId: route.device.id,
        deviceName: route.device.name,
        deviceRole: route.device.role,
        sn: route.device.sn,
        dedupeKey,
        status: 'pending',
        providerTaskId: '',
        attempts: 0,
        error: '',
        reprint: false,
        printSeq: 1,
        bytes: 0,
        scene: route.scene,
        issuedBy,
        createdAt: iso(at),
        sentAt: '',
        printedAt: '',
        nextAttemptAt: '',
        expiresAt: iso(at + (isDeliveryCopy(copy) ? deliveryJobTtlMs : printJobTtlMs)),
        source: 'local',
      }));
    }
    return out;
  });
  return { jobs: created, route };
}

/**
 * 发货成功后的统一入口。与 afterRedemption 同一套约定：
 * 同步建任务（事务内），下发放微任务里，绝不抛异常 —— 调用点已写好响应。
 */
export function afterDelivery(store, orderId, options = {}) {
  let created = [];
  let route = null;
  try {
    const result = queueDeliveryPrints(store, orderId, options);
    created = result.jobs;
    route = result.route;
  } catch (error) {
    console.error('发货出单建任务失败：', error.message);
    return [];
  }
  if (!created.length) return [];
  const client = options.client || createFeieClient(feieConfigFromEnv());
  setImmediate(() => {
    flushPrintQueue(store, { client, limit: created.length }).catch(error => console.error('发货出单下发失败：', error.message));
  });
  return created;
}

/* -------------------- 备货单 / 取消单 / 退货单 -------------------- */

/** 默认延时阈值（分钟）。后台「店铺配置」的 deliveryStockDelayMinutes 可改。 */
export const defaultStockDelayMinutes = 10;

/**
 * 备货单延时：付款后多久还没取消才出单。
 *
 * 为什么必须有延迟：付款瞬间就出纸，客户一后悔点退款，仓库已经按单拣完货了。
 * 10 分钟是「客户反悔窗口」与「仓库当天出货节奏」的折中，试运行期可能想改短观察，
 * 所以做成可调。上限 180 分钟，防止手误填成 10000 后当天一张备货单都不出。
 */
export function stockDelayMs(store) {
  const cfg = store.setting('config') || {};
  const raw = Number(cfg.deliveryStockDelayMinutes);
  const minutes = Number.isFinite(raw) && raw >= 0 ? raw : defaultStockDelayMinutes;
  return Math.max(0, Math.min(180, Math.round(minutes))) * 60 * 1000;
}

/**
 * 单号：前缀 + 日期 + 当日流水（如 BB20261206-0003）。
 *
 * 不能用「精确到秒的时间戳」：一轮巡检可能同时给好几单出纸，同一秒内会撞号，
 * 两张纸印着同一个「备货单号」，事后拿纸对账根本分不清谁是谁（2026-12-06 上线当天真实发生）。
 * 流水号按当天同前缀已有单号取最大值 +1，人眼可读、当天唯一。
 */
export function nextIssueNo(store, prefix, now) {
  const day = new Date(now).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10).replace(/-/g, '');
  const base = prefix + day + '-';
  const used = store.all('printJobs')
    .map(row => String(row.issueNo || ''))
    .filter(no => no.startsWith(base))
    .map(no => Number(no.slice(base.length)) || 0);
  const next = (used.length ? Math.max(...used) : 0) + 1;
  return base + String(next).padStart(4, '0');
}

/**
 * 备货单出哪台机。
 *
 *   供应链代发 → 平台总台（只留档、提醒别拣货）
 *   商家发货   → **该商家自己的机器**；没铺就落平台总台
 *   总仓发货   → 仓库机；没铺退总台
 *
 * 商家没铺机时**绝不借别家商家的机器**：那等于把一家的结算单打到另一家店里，
 * 既是数据泄漏也是商业事故。这一点与核销小票的 fallback 口径不同，别混用。
 */
export function pickStockDevice(store, order, party = stockPartyOf(store, order)) {
  const live = () => store.all('printDevices').filter(row => row.status !== 'removed' && row.status !== 'hidden');
  const byName = rows => rows.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'))[0];
  // 平台自有机 = 没有归属商家店铺的机器。商家的货只能出在「自己的机」或「平台的机」上，
  // 绝不能因为平台机不在线就落到另一家商家的机器上——那既是数据泄漏也是商业事故。
  const platformOwn = () => live().filter(row => !row.shopId);
  /**
   * 配送单专用机（role=delivery）：与核销票彻底分开的一台机器。
   * 核销路由只认 store/counter/warehouse 三个角色，看不到 delivery，
   * 所以「收银台照旧打核销票、仓库这台只打备货/取消/退货」是角色层面就隔开的，
   * 不靠设备排序或名称去区分。想把配送单收回总台，把这台的 role 改成 counter 即可。
   */
  const pickDelivery = () => {
    const rows = platformOwn().filter(row => row.role === 'delivery');
    return rows.length ? byName(rows) : null;
  };
  const pickPlatform = role => {
    const sameRole = platformOwn().filter(row => row.role === role);
    // 角色不符也认：宁可让总台机代打，也不能借商家的机器
    return sameRole.length ? byName(sameRole) : (byName(platformOwn()) || null);
  };
  if (party.kind === 'merchant' && party.shopId) {
    const own = live().filter(row => row.shopId === party.shopId);
    if (own.length) return byName(own);
    return pickDelivery() || pickPlatform('counter');
  }
  if (party.kind === 'warehouse') return pickDelivery() || pickPlatform('warehouse') || pickPlatform('counter');
  return pickDelivery() || pickPlatform('counter') || pickPlatform('warehouse');
}

function issuedByOf(actor) {
  return actor ? [actor.role === 'admin' ? '平台后台' : '店员', actor.name || actor.subject || ''].filter(Boolean).join(' · ') : '';
}

/** 建一条配送票任务（幂等：同一订单同一联次同一设备只建一次） */
function enqueueStockJob(store, { order, device, copy, at, issuedBy, extra = {} }) {
  const dedupeKey = printJobKey({ orderId: order.id, copy, deviceId: device.id });
  if (store.all('printJobs').some(row => row.dedupeKey === dedupeKey)) return null;
  return store.put('printJobs', store.id('printjob-'), {
    orderId: order.id,
    orderType: 'mall',
    copy,
    deviceId: device.id,
    deviceName: device.name,
    deviceRole: device.role,
    sn: device.sn,
    dedupeKey,
    status: 'pending',
    providerTaskId: '',
    attempts: 0,
    error: '',
    reprint: false,
    printSeq: 1,
    bytes: 0,
    scene: extra.scene || '',
    issuedBy,
    createdAt: iso(at),
    sentAt: '',
    printedAt: '',
    nextAttemptAt: '',
    expiresAt: iso(at + (isDeliveryCopy(copy) ? deliveryJobTtlMs : printJobTtlMs)),
    source: 'local',
    ...extra,
  });
}

/**
 * 出一张备货单。返回 { jobs, reason }。
 *
 * 前置条件全部是硬的：配送单、已付款、仍在待发货、还没出过。
 * 少一条就不出——宁可少印一张纸，也不能给仓库一张不该拣的单。
 */
export function queueStockPrint(store, orderId, options = {}) {
  const at = options.now || Date.now();
  const order = store.order(orderId);
  if (!order) return { jobs: [], reason: '订单不存在' };
  if (order.fulfillment !== 'delivery') return { jobs: [], reason: '自提单不出备货单' };
  if (!order.paymentAt) return { jobs: [], reason: '未支付' };
  if (order.stockTicket?.issueNo) return { jobs: [], reason: '已出过备货单', issued: true };
  if (store.all('printJobs').some(row => row.orderId === orderId && row.copy === 'stock')) return { jobs: [], reason: '已出过备货单', issued: true };
  if (order.state !== 'shipping') return { jobs: [], reason: '订单不在待发货状态：' + order.state };
  const delayMs = Number.isFinite(Number(options.delayMs)) ? Number(options.delayMs) : stockDelayMs(store);
  const paidAt = new Date(order.paymentAt).getTime();
  if (Number.isFinite(paidAt) && at - paidAt < delayMs) return { jobs: [], reason: '未到延时阈值' };

  const party = stockPartyOf(store, order);
  const device = options.deviceId ? store.get('printDevices', options.deviceId) : pickStockDevice(store, order, party);
  if (!device) {
    try { store.audit('system', '未出备货单：没有可用的打印机（' + party.name + '）', orderId); } catch { /* 审计失败不影响主流程 */ }
    return { jobs: [], reason: '没有可用的打印机' };
  }

  let issueNo = '';
  const created = store.transaction(() => {
    // 事务内复核一次：巡检与手动补打可能同时进来，两边都通过上面的检查就会各印一张
    const fresh = store.order(orderId);
    if (fresh.stockTicket?.issueNo) return null;
    // 单号必须在事务内取流水，否则同一轮巡检的几单会拿到同一个号
    issueNo = nextIssueNo(store, 'BB', at);
    const job = enqueueStockJob(store, {
      order,
      device,
      copy: 'stock',
      at,
      issuedBy: issuedByOf(options.actor),
      extra: { issueNo, delayMinutes: Math.round(delayMs / 60000), scene: '配送备货（' + party.name + '）' },
    });
    if (!job) return null;
    store.saveOrder({
      ...fresh,
      stockTicket: {
        issueNo,
        at: iso(at),
        partyKind: party.kind,
        partyName: party.name,
        deviceId: device.id,
        deviceName: device.name,
        delayMinutes: Math.round(delayMs / 60000),
      },
    });
    return job;
  });
  return created ? { jobs: [created], reason: '', issueNo, device } : { jobs: [], reason: '并发已出单', issued: true };
}

/**
 * 出取消单：备货单已经出过纸，订单又整单/部分退款。
 *
 * **没出过备货单就不出取消单**——没有需要作废的纸，再印一张只会让仓库多跑一趟。
 * 10 分钟内退款属于这种情况，正好符合「10 分钟内取消不出纸」的口径。
 */
export function queueCancelPrint(store, orderId, refund, options = {}) {
  const at = options.now || Date.now();
  const order = store.order(orderId);
  if (!order) return { jobs: [], reason: '订单不存在' };
  if (order.fulfillment !== 'delivery') return { jobs: [], reason: '自提单不出取消单' };
  const stockJob = store.all('printJobs').find(row => row.orderId === orderId && row.copy === 'stock');
  const originalIssueNo = order.stockTicket?.issueNo || stockJob?.issueNo || '';
  if (!stockJob && !originalIssueNo) return { jobs: [], reason: '未出过备货单，不出取消单' };
  if (store.all('printJobs').some(row => row.orderId === orderId && row.copy === 'stock-cancel' && row.refundId === refund?.id)) {
    return { jobs: [], reason: '该售后退款已出过取消单', issued: true };
  }
  const originalIssued = Boolean(stockJob && ['sent', 'printed'].includes(stockJob.status));
  const device = options.deviceId
    ? store.get('printDevices', options.deviceId)
    : (stockJob?.deviceId ? store.get('printDevices', stockJob.deviceId) : pickStockDevice(store, order));
  if (!device || device.status === 'removed') return { jobs: [], reason: '原备货单的打印机已删除，无法出取消单' };

  const job = enqueueStockJob(store, {
    order,
    device,
    copy: 'stock-cancel',
    at,
    issuedBy: issuedByOf(options.actor),
    extra: {
      issueNo: nextIssueNo(store, 'QX', at),
      refundId: refund?.id || '',
      originalIssued,
      originalIssueNo,
      scene: '配送取消（冲销备货单）',
    },
  });
  return job ? { jobs: [job], reason: '' } : { jobs: [], reason: '并发已出单', issued: true };
}

/**
 * 出退货单：货已经发出去了又退回来，商家据此入库。
 * 按审批金额印（refund.refundCents 快照），不按订单金额印。
 */
export function queueReturnPrint(store, orderId, refund, options = {}) {
  const at = options.now || Date.now();
  const order = store.order(orderId);
  if (!order) return { jobs: [], reason: '订单不存在' };
  if (order.fulfillment !== 'delivery') return { jobs: [], reason: '自提单不出退货单' };
  if (!order.shippedAt) return { jobs: [], reason: '尚未发货，应走取消单' };
  if (store.all('printJobs').some(row => row.orderId === orderId && row.copy === 'stock-return' && row.refundId === refund?.id)) {
    return { jobs: [], reason: '该售后退货已出过退货单', issued: true };
  }
  const device = options.deviceId ? store.get('printDevices', options.deviceId) : pickStockDevice(store, order);
  if (!device || device.status === 'removed') return { jobs: [], reason: '没有可用的打印机' };

  const job = enqueueStockJob(store, {
    order,
    device,
    copy: 'stock-return',
    at,
    issuedBy: issuedByOf(options.actor),
    extra: {
      issueNo: nextIssueNo(store, 'TH', at),
      refundId: refund?.id || '',
      scene: '配送退货（' + (refund?.scope === 'partial' ? '部分退货' : '整单退货') + '）',
    },
  });
  return job ? { jobs: [job], reason: '' } : { jobs: [], reason: '并发已出单', issued: true };
}

/**
 * 售后同意后的统一入口：**已发货出货单、未发货出取消单**。
 *
 * 判定用 order.shippedAt 而不是 state：退款审批时订单可能已经转到 refunded，
 * 状态被改写了，但「货有没有出门」这件事只由 shippedAt 说话。
 */
export function afterRefundPrint(store, refund, options = {}) {
  if (!refund?.orderId) return [];
  let created = [];
  let reason = '';
  try {
    const order = store.order(refund.orderId);
    if (!order) return [];
    const result = order.shippedAt
      ? queueReturnPrint(store, refund.orderId, refund, options)
      : queueCancelPrint(store, refund.orderId, refund, options);
    created = result.jobs || [];
    reason = result.reason || '';
  } catch (error) {
    console.error('售后退款出单建任务失败：', error.message);
    return [];
  }
  if (!created.length) {
    if (reason) console.log('售后退款未出纸：', refund.orderId, reason);
    return [];
  }
  const client = options.client || createFeieClient(feieConfigFromEnv());
  setImmediate(() => {
    flushPrintQueue(store, { client, limit: created.length }).catch(error => console.error('售后退款出单下发失败：', error.message));
  });
  return created;
}

/**
 * 备货单规则的「起算时刻」。
 *
 * 为什么必须有：巡检是按 paymentAt 现算的，功能一上线，**所有积压的待发货单**
 * 都会在同一个 30 秒周期里同时到点，十几张纸一起吐出来，纸是钱、仓库也会懵。
 * 所以记一个上线时刻，只对之后付款的订单生效；存量单由人工决定要不要补。
 * 存在独立 key 而不是 config 里，避免运营在「店铺配置」表单保存时把它冲掉。
 */
export function stockEnabledSince(store) {
  const row = store.setting('deliveryStockRules') || {};
  const at = Date.parse(String(row.since || ''));
  return Number.isFinite(at) ? at : 0;
}

/**
 * 巡检：把「付款已满 N 分钟、仍是待发货、还没出过备货单」的配送单找出来。
 *
 * 不用定时器逐单计时：服务重启、机器断电、离线补打都会把内存里的计时器清空。
 * 每次巡检按 paymentAt 现算，任何时刻重启都不会丢单，也不会重复出单。
 */
export function pendingStockOrders(store, { now = Date.now(), delayMs = stockDelayMs(store), limit = 50, since } = {}) {
  const ids = store.db.prepare("select id from orders where state='shipping' order by created desc limit 500").all().map(row => row.id);
  const printed = new Set(store.all('printJobs').filter(row => row.copy === 'stock').map(row => row.orderId));
  const startAt = Number.isFinite(Number(since)) ? Number(since) : stockEnabledSince(store);
  const due = [];
  for (const id of ids) {
    if (printed.has(id)) continue;
    const order = store.order(id);
    if (!order || order.fulfillment !== 'delivery' || !order.paymentAt) continue;
    if (order.stockTicket?.issueNo) continue;
    const paidAt = new Date(order.paymentAt).getTime();
    if (!Number.isFinite(paidAt)) continue;
    // 起算时刻之前的存量单不自动补：一次性吐十几张纸比漏单更难收拾
    if (startAt && paidAt < startAt) continue;
    if (now - paidAt < delayMs) continue;
    due.push(order);
    if (due.length >= Math.max(1, limit)) break;
  }
  return due;
}

/** 巡检入口：到点建任务并立刻下发一轮。绝不抛异常（挂在 30 秒定时器上）。 */
export async function flushStockPrints(store, options = {}) {
  const now = options.now || Date.now();
  let due = [];
  try {
    due = pendingStockOrders(store, { now, delayMs: options.delayMs, limit: options.limit || 20 });
  } catch (error) {
    console.error('备货单巡检查询失败：', error.message);
    return { due: 0, created: 0 };
  }
  if (!due.length) return { due: 0, created: 0 };
  const created = [];
  for (const order of due) {
    try {
      const result = queueStockPrint(store, order.id, { now, delayMs: options.delayMs });
      if (result.jobs?.length) created.push(...result.jobs);
    } catch (error) {
      console.error('备货单建任务失败：', order.id, error.message);
    }
  }
  if (!created.length) return { due: due.length, created: 0 };
  const client = options.client || createFeieClient(feieConfigFromEnv());
  try {
    await flushPrintQueue(store, { client, now, limit: created.length });
  } catch (error) {
    console.error('备货单下发失败：', error.message);
  }
  return { due: due.length, created: created.length };
}
