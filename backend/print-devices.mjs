/**
 * 打印设备与打印任务（飞鹅云）
 *
 * 设备角色决定「核销时谁来出纸」：
 *   store     门店机 —— 门店订单核销时出客户联
 *   counter   总台收银台 —— 门店订单核销时出存根联；总仓核销时出客户联
 *   warehouse 仓库 —— 总仓核销时出存根联
 *   delivery  配送单专用 —— **不参与任何核销路由**，只出备货单/取消单/退货单/结算单
 *
 * delivery 这个角色是刻意与核销票分开的：老板要求「配送单走仓库那台新机器、核销票留在收银台」，
 * 如果新机挂 warehouse，总仓自提核销的存根联会被它抢走。核销路由（printRoute）只认前三个角色，
 * 所以只要 role=delivery，这台机器在核销链路上就是不可见的。
 *
 * 另有两个**独立的归属字段**，与角色互不干扰：
 *   storeId  绑线下门店（stores），决定核销小票从哪台机出
 *   shopId   绑商家店铺（platformShops），决定「商家发货的备货单」从哪台机出
 * 一台商家的机器可以同时绑门店与店铺：核销票按 storeId 路由，备货单按 shopId 路由。
 * 不合并成一个字段，是因为两者是多对多关系——一个商家可以有多家门店、一个门店也可能
 * 同时是平台自提点，合成一个字段就只能二选一。
 *
 * 安全口径：KEY 落库但接口永不回显明文，只给 hasKey + 掩码；UKEY 只存服务器 .env。
 */
import crypto from 'node:crypto';
import { fail } from './domain.mjs';
import { renderTestPage, paperLineWidth, ticketPapers } from './print-ticket.mjs';

export const printDeviceRoles = { store: '门店', counter: '总台收银台', warehouse: '仓库', delivery: '配送单专用' };
// 全店铺机统一 58mm 小票机（飞鹅 FP-V58-H 一类，32 半角位）。
// ticketPapers 里仍留着 80mm 只是为了把历史记录渲染出来，不再作为可选纸型。
export const printPapers = ['58mm'];
export const printPaperLabel = { '58mm': '58mm（32 位 / 手撕）', '80mm': '80mm（48 位 / 旧机型）' };
const paperKind = value => value === '80mm' ? '80mm' : '58mm';

const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max);
const validSn = sn => /^[A-Za-z0-9]{4,32}$/.test(sn);

export function printDevices(store, { includeHidden = false } = {}) {
  return store.all('printDevices')
    .filter(row => row.status !== 'removed' && (includeHidden || row.status !== 'hidden'))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
}

/** KEY 只回显首尾各 2 位；未设置时给空串，前端据此提示「未填写」 */
export function maskKey(key) {
  const value = String(key || '');
  if (!value) return '';
  if (value.length <= 4) return '****';
  return value.slice(0, 2) + '****' + value.slice(-2);
}

export function printDeviceView(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    roleLabel: printDeviceRoles[row.role] || row.role,
    storeId: row.storeId || '',
    storeName: row.storeName || '',
    shopId: row.shopId || '',
    shopName: row.shopName || '',
    pointId: row.pointId || '',
    paperWidth: paperKind(row.paperWidth),
    cutter: row.cutter === true,
    sn: row.sn || '',
    hasKey: Boolean(row.key),
    keyMasked: maskKey(row.key),
    stubDuty: Boolean(row.stubDuty),
    status: row.status || 'normal',
    lastOnlineAt: row.lastOnlineAt || '',
    lastOnlineLabel: row.lastOnlineLabel || '',
    lastPrintedAt: row.lastPrintedAt || '',
    note: row.note || '',
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

/** 渲染器需要的纸型参数：纸型从设备取，切刀也按设备（未设置的老记录按手撕处理） */
export function devicePrintOptions(device) {
  const paper = paperKind(device?.paperWidth);
  return { paper, lineWidth: paperLineWidth(paper), cutter: device?.cutter === true };
}

export function savePrintDevice(store, id, input = {}, actor) {
  const old = id ? store.get('printDevices', id) : null;
  if (id && !old) fail('打印设备不存在', 404);
  if (old && input.version !== undefined && old.version !== input.version) fail('资料已被另一窗口修改，请刷新后再保存', 409);

  const role = clean(input.role, 20) || old?.role || 'store';
  if (!printDeviceRoles[role]) fail('设备角色只能是' + Object.values(printDeviceRoles).join(' / '));

  const name = clean(input.name, 60) || old?.name;
  if (!name) fail('请填写设备名称，例如「南山旗舰店·收银台」');

  const storeId = clean(input.storeId, 80) || '';
  if (role === 'store') {
    if (!storeId) fail('门店用打印机必须绑定门店');
    const shop = store.get('stores', storeId);
    if (!shop || shop.status !== 'normal') fail('绑定的门店不存在或已停用', 404);
  }

  const sn = clean(input.sn, 40);
  if (!validSn(sn)) fail('打印机编号 SN 应为 4–32 位字母或数字（机器底部标签）');
  const duplicated = store.all('printDevices').find(row => row.sn === sn && row.id !== (old?.id || '') && row.status !== 'removed');
  if (duplicated) fail('该 SN 已绑定到「' + duplicated.name + '」，请勿重复录入');

  // 全店统一 58mm：不传就按 58mm，历史 80mm 记录再保存一次也会被升级成 58mm。
  const paperWidth = clean(input.paperWidth, 8) || '58mm';
  if (!printPapers.includes(paperWidth)) fail('纸型统一为 58mm，不再支持 80mm');

  // KEY 允许留空更新：留空表示沿用旧值，避免每次改个名字都要重新抄密钥
  const key = clean(input.key, 60) || old?.key || '';
  if (!key) fail('请填写打印机密钥 KEY（机器底部标签，飞鹅后台也可见）');

  // 归属商家店铺：只有商家自己的机器才填。备货单按这个字段找机器，
  // 填错 = 把别家的结算单打到这家店里，所以必须校验店铺真实存在。
  const shopId = clean(input.shopId, 80) || '';
  const platformShop = shopId ? store.get('platformShops', shopId) : null;
  if (shopId && !platformShop) fail('归属的商家店铺不存在', 404);

  const shop = storeId ? store.get('stores', storeId) : null;
  const row = store.put('printDevices', old?.id || store.id('printer-'), {
    name,
    role,
    storeId: role === 'store' ? storeId : storeId || '',
    storeName: shop?.name || old?.storeName || '',
    shopId,
    shopName: platformShop ? (platformShop.shopname || platformShop.name || '') : '',
    pointId: clean(input.pointId, 80),
    paperWidth,
    cutter: input.cutter === undefined ? (old?.cutter === true) : Boolean(input.cutter),
    sn,
    key,
    stubDuty: input.stubDuty === undefined ? (old?.stubDuty ?? role === 'counter') : Boolean(input.stubDuty),
    status: clean(input.status, 20) || old?.status || 'normal',
    note: clean(input.note, 200),
    lastOnlineAt: old?.lastOnlineAt || '',
    lastOnlineLabel: old?.lastOnlineLabel || '',
    lastPrintedAt: old?.lastPrintedAt || '',
    source: 'local',
  }, old?.version);

  store.audit(actor?.subject || 'system', old ? '修改打印设备' : '新增打印设备', row.id);
  return printDeviceView(row);
}

export function removePrintDevice(store, id, actor) {
  const row = store.get('printDevices', id);
  if (!row) fail('打印设备不存在', 404);
  store.remove('printDevices', id);
  store.audit(actor?.subject || 'system', '删除打印设备', id);
  return { id };
}

/** 记录一次在线状态查询结果，便于后台看到「最后一次在线」 */
export function markDeviceStatus(store, id, { online, label, at = new Date().toISOString() }) {
  const row = store.get('printDevices', id);
  if (!row) return null;
  if (online) {
    store.put('printDevices', id, { ...row, lastOnlineAt: at, lastOnlineLabel: label || '在线' }, row.version);
  }
  return { online: Boolean(online), label: label || '', at };
}

/**
 * 发一张测试页。返回 {device, taskId, content} 或抛错（错误信息可直接展示给运营）。
 * client 由调用方注入 createFeieClient()，便于测试替换。
 */
export async function testPrintDevice(store, id, actor, client, options = {}) {
  const row = store.get('printDevices', id);
  if (!row) fail('打印设备不存在', 404);
  if (!client?.enabled) fail('飞鹅云打印未配置：请在服务器 .env 填写 FHBOSS_FEIE_USER 与 FHBOSS_FEIE_UKEY', 503);
  const paper = devicePrintOptions(row);
  const { content } = renderTestPage({
    deviceName: row.name,
    sn: row.sn,
    role: printDeviceRoles[row.role] || row.role,
    paper: paper.paper,
    cutter: paper.cutter,
    at: options.at,
  });
  let result;
  try {
    result = await client.printMsg({ sn: row.sn, content, times: 1 });
  } catch (error) {
    const current = store.get('printDevices', id);
    if (current) store.put('printDevices', id, { ...current, lastError: String(error.message || error).slice(0, 300) }, current.version);
    store.audit(actor?.subject || 'system', '测试打印失败', id);
    throw error;
  }
  const latest = store.get('printDevices', id);
  store.put('printDevices', id, { ...latest, lastPrintedAt: new Date().toISOString(), lastError: '' }, latest.version);
  store.audit(actor?.subject || 'system', '打印设备测试页', id);
  return { device: printDeviceView(store.get('printDevices', id)), taskId: result.taskId, content };
}

/** 打印任务：幂等键 orderId + copy + deviceId（补打除外） */
export function printJobKey({ orderId, copy, deviceId, reprint = false, seq = 0 }) {
  return crypto.createHash('sha256').update([orderId, copy, deviceId, reprint ? 'reprint' : 'first', String(seq)].join('\0')).digest('hex').slice(0, 32);
}

export function printJobs(store, { orderId = '', status = '', limit = 100 } = {}) {
  return store.all('printJobs')
    .filter(row => (!orderId || row.orderId === orderId) && (!status || row.status === status))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
}
