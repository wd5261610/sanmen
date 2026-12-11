/**
 * 全境供应链云 · 回调与消息落库
 *
 * 平台支持两种触达方式：
 *   1) 订阅回调（应用里配的 callback 地址）—— 实时，但要自己扛住重试与伪造；
 *   2) 消息池轮询（listMessages）—— 拉模式，上限 1000 条，不删就不再推新的。
 *
 * 两条路都汇到同一张 supplierMessages 里，靠 msgKey 去重，所以
 * 同一个事件被推两次、或「回调 + 轮询」各来一次，都不会重复入账。
 *
 * 关键取舍：**回调只当触发器，不当数据源**。
 * 平台没公开回调签名规则，因此验签失败一律不阻断（只打标记），
 * 真正的金额和状态改动必须回头调接口查一遍再落账 —— 伪造一条回调最多让我们多查一次。
 */
import { createHash } from 'node:crypto';
import { changeCloudConfig, verifyCallback, messageEnumText } from './changecloud.mjs';

export const supplierMessageKind = 'supplierMessages';
export const SUPPLIER_MESSAGE_RETENTION = 2000;

const clip = (value, max = 500) => (value === undefined || value === null ? '' : String(value).slice(0, max));

/** 真实来源 IP：nginx 反代会带 x-forwarded-for */
const ipOf = headers => {
  const raw = headers?.['x-forwarded-for'];
  return clip(String(Array.isArray(raw) ? raw[0] : raw || headers?.['x-real-ip'] || '').split(',')[0].trim(), 60);
};

const msgKeyOf = (body, rawBody) => {
  const explicit = body?.id ?? body?.messageId ?? body?.msgId;
  if (explicit !== undefined && explicit !== null && explicit !== '') return 'msg-' + clip(explicit, 64);
  return 'hash-' + createHash('sha1').update(rawBody || '').digest('hex').slice(0, 20);
};

/** 消息里可能带业务单号，抽出来便于后台检索；抽不到就留空，不影响落库 */
const pickRefs = content => {
  const refs = { orderSn: '', returnSn: '', outOrderSn: '', deliverySn: '' };
  if (!content || typeof content !== 'object') return refs;
  const source = content.data && typeof content.data === 'object' ? { ...content, ...content.data } : content;
  for (const key of Object.keys(refs)) if (source[key]) refs[key] = clip(source[key], 64);
  return refs;
};

/**
 * 消息 content 常带雪花 ID（19 位），直接 JSON.parse 会丢精度
 * （1992228956299132930 → 1992228956299133000，实测首笔实单就是这样）。
 * 解析前先把 16 位以上的裸数字包成字符串，保住原值。
 */
export function parseContentSafe(text) {
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text.replace(/([:,\[]\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
  } catch {
    return text;
  }
}

function prune(store) {
  try {
    const rows = store.all(supplierMessageKind)
      .filter(row => !row.deleted)
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    for (const row of rows.slice(SUPPLIER_MESSAGE_RETENTION)) store.remove(supplierMessageKind, row.id);
  } catch {
    /* 清理失败不影响主流程 */
  }
}

/**
 * 收一条回调。
 * @returns {{ code: number, msg: string, data: object }}
 */
export function handleChangeCloudCallback(store, rawBody, headers = {}, { ip = '' } = {}) {
  const config = changeCloudConfig();
  let body = null;
  try { body = JSON.parse(rawBody || '{}'); } catch { body = null; }

  const check = config.appSecret
    ? verifyCallback(headers, rawBody, config.appSecret)
    : { verified: false, reason: 'not-configured' };

  const msgKey = msgKeyOf(body, rawBody);
  const existing = store.get(supplierMessageKind, msgKey);

  // 去重：同一条消息第二次到达只更新「最后到达时间」，不新增、不重复触发业务
  if (existing && !existing.deleted) {
    store.put(supplierMessageKind, msgKey, { ...existing, lastSeenAt: new Date().toISOString(), seenCount: Number(existing.seenCount || 1) + 1 });
    return { code: 0, msg: 'ok(duplicate)', data: { received: true, duplicate: true, verified: check.verified } };
  }

  const enumNum = Number(body?.enumNum ?? body?.enum ?? 0);
  let content = body?.content ?? body?.data ?? null;
  if (typeof content === 'string') {
    content = parseContentSafe(content);
  }

  const row = {
    at: new Date().toISOString(),
    source: 'callback',
    enumNum: Number.isFinite(enumNum) ? enumNum : 0,
    enumText: messageEnumText[enumNum] || '',
    verified: check.verified === true,
    verifyReason: clip(check.reason, 120),
    ip: clip(ip, 60) || ipOf(headers),
    // 平台推送的真实签名规则尚未公布，先原样留一份 header 便于反查：
    // 首笔实单的 sign 在 body 里，但验签未通过，说明还有字段没进我们的候选集。
    headers: clip(JSON.stringify(headers || {}), 900),
    ...pickRefs(content),
    content: typeof content === 'string' ? clip(content, 1500) : content,
    raw: clip(rawBody, 2000),
    processed: false,
    processedAt: '',
    seenCount: 1
  };
  store.put(supplierMessageKind, msgKey, row);
  prune(store);
  return { code: 0, msg: 'ok', data: { received: true, duplicate: false, verified: check.verified } };
}

/**
 * 拉消息池并落库。调用方拿到的是「新增了几条」，便于日志观察。
 * 注意：平台侧不删就收不到新消息，所以落库成功后要按 id 删除（由调用方决定节奏）。
 */
export async function pullSupplierMessages(store, client, { limit = 200 } = {}) {
  const result = await client.listMessages({});
  const list = Array.isArray(result.data) ? result.data : [];
  const rows = list.slice(0, limit);
  let added = 0;
  for (const item of rows) {
    const msgKey = msgKeyOf(item, JSON.stringify(item));
    if (store.get(supplierMessageKind, msgKey)) continue;
    const enumNum = Number(item.enumNum || 0);
    let content = item.content ?? null;
    if (typeof content === 'string') {
      content = parseContentSafe(content);
    }
    store.put(supplierMessageKind, msgKey, {
      at: new Date().toISOString(),
      source: 'poll',
      enumNum,
      enumText: messageEnumText[enumNum] || '',
      verified: true,
      verifyReason: '',
      ip: '',
      ...pickRefs(content),
      content: typeof content === 'string' ? clip(content, 1500) : content,
      raw: clip(JSON.stringify(item), 2000),
      processed: false,
      processedAt: '',
      seenCount: 1
    });
    added += 1;
  }
  if (added) prune(store);
  return { fetched: rows.length, added, ids: rows.map(item => item.id).filter(id => id !== undefined && id !== null) };
}

/** 后台展示：只露 appKey 前后各 4 位，secret 一律不回显 */
export function supplierMessageView(store, { limit = 50, onlyUnprocessed = false } = {}) {
  const config = changeCloudConfig();
  const rows = store.all(supplierMessageKind)
    .filter(row => !row.deleted && (!onlyUnprocessed || !row.processed))
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  const maskedKey = config.appKey ? config.appKey.slice(0, 4) + '****' + config.appKey.slice(-4) : '';
  return {
    configured: Boolean(config.appKey && config.appSecret),
    disabled: config.disabled,
    baseUrl: config.baseUrl,
    appKeyMasked: maskedKey,
    callbackPath: '/api/changecloud/callback',
    pending: store.all(supplierMessageKind).filter(row => !row.deleted && !row.processed).length,
    rows
  };
}

export function markSupplierMessageProcessed(store, id, note = '') {
  const row = store.get(supplierMessageKind, id);
  if (!row || row.deleted) return null;
  return store.put(supplierMessageKind, id, { ...row, processed: true, processedAt: new Date().toISOString(), note: clip(note, 200) });
}
