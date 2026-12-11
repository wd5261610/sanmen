/**
 * 微信快递接口的业务层：把「订单」翻译成「运单」。
 *
 * 分工：
 *   wechat-express.mjs  只负责调接口（拿 token、拼 URL、翻译错误码）
 *   本模块              负责业务判断（能不能取号、寄件人从哪来、货物多重、取号后回写什么）
 *
 * 三条硬规则（都来自官方文档，写错了会静默失败）：
 *   1. 顺丰散单必须传 expect_time，否则没有快递员上门；
 *   2. 商品图片必须是**绝对 URL**，相对路径会报 9300535；
 *   3. 同一个 order_id 重复下单不会开新单，所以取消后重取要换 order_id。
 */
import { createWechatExpress, wechatExpressConfigFromEnv, wechatWaybillPayload, pathTypeNames, pathTypeTone } from './wechat-express.mjs';
import { createFhdExpress, fhdExpressConfigFromEnv } from './fhd-express.mjs';

let injected = null;
let lazy = null;
let lazyProvider = '';

/**
 * 取号通道：默认走微信快递接口，后台「物流与展示配置」里把取号服务商切成 fhd 就走风火递。
 * 两个通道的方法签名完全一致，业务层无感；风火递没配凭证时 status().enabled=false，
 * 后台会提示缺哪个环境变量，不会静默回退到微信（免得打出别家单号）。
 */
function client(store) {
  if (injected) return injected;
  const provider = String(store?.setting?.('config')?.expressProvider || 'wechat') === 'fhd' ? 'fhd' : 'wechat';
  if (!lazy || lazyProvider !== provider) {
    lazy = provider === 'fhd' ? createFhdExpress(fhdExpressConfigFromEnv()) : createWechatExpress(wechatExpressConfigFromEnv());
    lazyProvider = provider;
  }
  return lazy;
}

/** 后台展示用：当前是哪条通道 */
export function expressProvider(store) {
  return String(store?.setting?.('config')?.expressProvider || 'wechat') === 'fhd' ? 'fhd' : 'wechat';
}

export function useExpressClient(instance) { injected = instance; }
export function resetExpressClient() { injected = null; lazy = null; lazyProvider = ''; }

const text = value => String(value ?? '').trim();
const keep2 = value => Math.round(Number(value || 0) * 100) / 100;

/**
 * 从整串地址里拆出省/市/区县。
 * 快递下单要求分开传，但会员填的是「浙江省台州市三门县海游街道…」一整串。
 * 拆不出来就只传 address，让快递公司自己解析（顺丰能识别完整地址）。
 */
export function parseRegion(raw) {
  // 分隔符（空格、中英文逗号、顿号）一并抹掉：会员常填「浙江省，台州市，三门县，平安路1号」，
  // 不抹的话「，台州市」会被当成市名，把逗号传给快递公司。
  const value = text(raw).replace(/[\s,，、]+/g, '');
  const empty = { province: '', city: '', area: '' };
  if (!value) return empty;
  const municipality = value.match(/^(北京市|上海市|天津市|重庆市)/);
  if (municipality) {
    const rest = value.slice(municipality[1].length);
    const area = rest.match(/^(.{2,10}?(?:区|县))/);
    return { province: municipality[1], city: municipality[1], area: area ? area[1] : '' };
  }
  const province = value.match(/^(.{2,12}?(?:省|自治区|特别行政区))/);
  const afterProvince = province ? value.slice(province[1].length) : value;
  const city = afterProvince.match(/^(.{2,12}?(?:市|自治州|地区|盟))/);
  const afterCity = city ? afterProvince.slice(city[1].length) : afterProvince;
  const area = afterCity.match(/^(.{2,12}?(?:区|县|市|旗))/);
  return {
    province: province ? province[1] : '',
    city: city ? city[1] : '',
    area: area ? area[1] : ''
  };
}

/** 详细地址：省市区已单独传，这里去掉前缀，只留门牌那一段（全被拆空时回退原串） */
export function regionDetail(value) {
  const raw = text(value);
  if (!raw) return '';
  const region = parseRegion(raw);
  // 会员填地址时常带分隔符：「浙江省 台州市 三门县 平安路284号」。
  // 逐段剥离后必须吃掉后面的空格/逗号，否则第二段起 startsWith 就匹配不上，
  // 详细地址会把市、区又重复带一遍（面单上印成「浙江省 台州市 三门县 台州市 三门县 …」）。
  const parts = [region.province, region.city, region.area].filter(Boolean);
  let rest = raw.trim();
  for (let guard = 0; guard < 4; guard++) {
    let stripped = false;
    for (const part of parts) {
      if (!rest.startsWith(part)) continue;
      rest = rest.slice(part.length).replace(/^[\s,，、]+/, '');
      stripped = true;
    }
    if (!stripped) break;
  }
  // 整串只有省市区（剥到空）时保留原串，别返回空地址
  return rest.trim() || raw;
}

/** 寄件人：优先用后台「物流与展示配置」里填的寄件信息，没填就退回店铺资料 */
export function expressSender(store) {
  const config = store.setting('config') || {};
  const shop = store.setting('shop') || {};
  const raw = text(config.sendAddress) || text(shop.address);
  const region = parseRegion(raw);
  return {
    name: text(config.sendName) || text(shop.shopname) || '渔洲易选',
    mobile: text(config.sendPhone) || text(shop.servicePhone),
    province: region.province, city: region.city, area: region.area,
    address: raw,
    complete: Boolean(text(config.sendName) && text(config.sendPhone) && raw)
  };
}

/** 会员在哪个小程序 openid 下：优先支付单里的，其次微信身份绑定表 */
function openidOf(store, order) {
  const paid = text(order?.wechatPayment?.openid);
  if (paid) return paid;
  try {
    const row = store.db.prepare('SELECT open_id FROM wechat_identities WHERE member_id=? ORDER BY created LIMIT 1').get(order.memberId);
    return text(row?.open_id);
  } catch { return ''; }
}

/** 货物重量：按商品自带重量累加，没填按 1kg/件，最少 0.1kg */
export function cargoWeight(order) {
  const total = (order.items || []).reduce((sum, item) => sum + (Number(item.weight) || 1) * (Number(item.quantity) || 1), 0);
  return Math.max(0.1, keep2(total));
}

/** 快递接口要求商品图是绝对地址；/assets 与 /uploads 由服务端直接托管 */
export function absoluteImage(image, origin) {
  const value = text(image);
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  const base = text(origin).replace(/\/+$/, '');
  if (!base) return '';
  return base + (value.startsWith('/') ? value : '/' + value);
}

/** 后台发货面板要的数据：接口是否可用、可选快递公司、已绑定账号 */
export async function expressOverview(store, { refresh = false } = {}) {
  const c = client(store);
  const status = { ...c.status(), provider: expressProvider(store) };
  if (!status.enabled) return { ...status, ok: false, list: [], accounts: [], sender: expressSender(store) };
  try {
    const [companies, accounts] = await Promise.all([c.deliveryCompanies({ refresh }), c.accounts({ refresh })]);
    return { ...status, ok: true, list: companies.list, accounts: accounts.list, sender: expressSender(store) };
  } catch (error) {
    return { ...status, ok: false, list: [], accounts: [], sender: expressSender(store), error: error.message };
  }
}

/** 选中的快递公司与客户编码：已绑定的优先，其次散单编码 */
function pickCarrier(overview, deliveryId, bizId) {
  const company = overview.list.find(c => c.id === deliveryId);
  if (!company) return { error: '快递公司不在微信支持列表内：' + deliveryId };
  const bound = overview.accounts.find(a => a.deliveryId === deliveryId && (!bizId || a.bizId === bizId));
  const chosenBizId = text(bizId) || text(bound?.bizId) || text(company.cashBizId);
  if (!chosenBizId) return { error: company.name + ' 未绑定快递账号，且不支持散单，请先在小程序后台「物流助手」绑定' };
  const services = bound?.services?.length ? bound.services : company.services;
  return { company, bizId: chosenBizId, services, usingCash: !bound };
}

/**
 * 生成运单（取号）。只写运单，不推进订单状态——
 * 「取号」和「确认发货」是两件事：可以先打单贴箱，再一起点发货。
 */
export async function createExpressWaybill(store, order, input = {}, actor = {}) {
  const c = client(store);
  // 风火递没有服务端取号接口：订单是「推送过去由人在风火递端打单」，单号靠回调回传。
  // 这里必须显式拦住，否则会走到 pickCarrier 报「未绑定账号」，运营看不出真正原因。
  if (expressProvider(store) === 'fhd') throw Object.assign(new Error('当前取号服务商是风火递：风火递不支持服务端取号，请在发货面板点「推送到风火递」，在风火递端打单后单号会自动回传'), { status: 409 });
  if (!c.status().enabled) throw Object.assign(new Error('快递通道未启用：' + (c.status().reason || '请检查配置')), { status: 409 });
  if (!order) throw Object.assign(new Error('订单不存在'), { status: 404 });
  if (order.fulfillment === 'pickup') throw Object.assign(new Error('自提订单不需要取号'), { status: 409 });
  if (order.state !== 'shipping') throw Object.assign(new Error('只有「待发货」订单可以取号'), { status: 409 });
  if (order.express?.waybillId) throw Object.assign(new Error('该订单已取号：' + order.express.waybillId + '，如需换单请先取消运单'), { status: 409 });

  const sender = expressSender(store);
  if (!sender.complete) throw Object.assign(new Error('请先在「物流与展示配置」填写寄件人姓名、电话和地址'), { status: 409 });

  const overview = await expressOverview(store);
  if (!overview.ok) throw Object.assign(new Error('快递接口不可用：' + (overview.error || overview.reason || '未知原因')), { status: 502 });

  const deliveryId = text(input.deliveryId) || overview.defaultDeliveryId || 'SF';
  const picked = pickCarrier(overview, deliveryId, input.bizId);
  if (picked.error) throw Object.assign(new Error(picked.error), { status: 409 });

  const serviceType = Number.isFinite(Number(input.serviceType)) ? Number(input.serviceType) : 0;
  const service = picked.services.find(s => s.type === serviceType) || picked.services.find(s => s.type === 0) || picked.services[0] || { type: 0, name: '标准快递' };

  const receiverAddress = text(order.address?.address);
  const receiverRegion = parseRegion(receiverAddress);
  const openid = openidOf(store, order);
  const origin = text(process.env.FHBOSS_PUBLIC_ORIGIN) || 'https://api.haohuomall.cn';
  const items = (order.items || []).filter(item => item?.name);

  // 取消过运单的订单不能复用原 order_id，否则微信会当成同一单不再开新运单
  const history = Array.isArray(order.expressHistory) ? order.expressHistory : [];
  const expressOrderId = history.length ? order.id + '-R' + history.length : order.id;

  // 顺丰散单必传 expect_time，否则没有快递员上门；默认约 2 小时后
  const expectTime = Number.isFinite(Number(input.expectTime)) && Number(input.expectTime) > Math.floor(Date.now() / 1000)
    ? Math.floor(Number(input.expectTime))
    : Math.floor(Date.now() / 1000) + 2 * 3600;

  // 各通道自己翻译报文字段：微信要 add_source/shop.detail_list，风火递要 outOrderNo/goods
  const ctx = {
    orderId: expressOrderId,
    company: picked.company,
    bizId: picked.bizId,
    service,
    openid,
    wxAppId: c.status().appId,
    remark: text(input.remark).slice(0, 200),
    expectTime,
    sender: {
      name: sender.name, mobile: sender.mobile,
      province: sender.province, city: sender.city, area: sender.area,
      address: regionDetail(sender.address)
    },
    receiver: {
      name: text(order.address?.name) || '收件人',
      mobile: text(order.address?.phone),
      province: receiverRegion.province, city: receiverRegion.city, area: receiverRegion.area,
      address: regionDetail(receiverAddress)
    },
    cargo: {
      count: 1,
      weight: Number.isFinite(Number(input.weight)) && Number(input.weight) > 0 ? keep2(input.weight) : cargoWeight(order),
      spaceX: Number(input.spaceX) || 30,
      spaceY: Number(input.spaceY) || 20,
      spaceZ: Number(input.spaceZ) || 20
    },
    items: items.map(item => ({
      name: text(item.name),
      count: Number(item.quantity) || 1,
      image: absoluteImage(item.image, origin),
      skuName: text(item.skuName) || '默认规格'
    }))
  };
  const payload = c.buildWaybillPayload ? c.buildWaybillPayload(ctx) : wechatWaybillPayload(ctx);

  const result = await c.createWaybill(payload);
  const now = new Date().toISOString();
  const express = {
    deliveryId: picked.company.id,
    deliveryName: picked.company.name,
    bizId: picked.bizId,
    usingCash: picked.usingCash,
    serviceType: service.type,
    serviceName: service.name,
    expressOrderId,
    waybillId: result.waybillId,
    expectTime,
    weight: ctx.cargo.weight,
    createdAt: now,
    createdBy: text(actor.subject) || 'admin'
  };
  const next = { ...order, carrier: picked.company.name, trackingNo: result.waybillId, express };
  store.saveOrder(next);
  store.audit(actor.subject, '快递取号 ' + picked.company.name + ' ' + result.waybillId, 'orders/' + order.id);
  return { order: next, express };
}

/** 电子面单：优先返回可直接打印的 HTML；通道只给打印链接时把 url 一起交出去，让后台跳转 */
export async function expressLabel(store, order, { printType = 1 } = {}) {
  const express = order?.express;
  if (!express?.waybillId) throw Object.assign(new Error('该订单还没有运单，请先取号'), { status: 409 });
  const result = await client(store).getWaybill({
    orderId: express.expressOrderId || order.id,
    deliveryId: express.deliveryId,
    waybillId: express.waybillId,
    openid: openidOf(store, order),
    printType
  });
  if (!result.html && !result.url) throw Object.assign(new Error('快递公司未返回面单数据，请改用快递管家或网点打印'), { status: 502 });
  return { ...result, deliveryName: express.deliveryName, waybillId: express.waybillId };
}

/** 轨迹：最新一条排最前，供小程序时间轴直接渲染 */
export async function expressPath(store, order) {
  const express = order?.express;
  const waybillId = text(express?.waybillId) || text(order?.trackingNo);
  if (!waybillId) throw Object.assign(new Error('该订单还没有运单号'), { status: 409 });
  let deliveryId = text(express?.deliveryId);
  let deliveryName = text(express?.deliveryName) || text(order?.carrier);
  if (!deliveryId && deliveryName) {
    // 手工登记的订单只有中文名：反查一次快递公司列表，查不到就明确告知不支持。
    // 注意必须先判 deliveryName 非空——空字符串会让 includes('') 命中的第一家快递公司，查错单。
    try {
      const { list } = await client(store).deliveryCompanies();
      const hit = list.find(c => c.name === deliveryName) || list.find(c => c.name.includes(deliveryName) || deliveryName.includes(c.name));
      if (hit) { deliveryId = hit.id; deliveryName = hit.name; }
    } catch { /* 忽略：下面统一报错 */ }
  }
  if (!deliveryId) throw Object.assign(new Error('该订单是手工登记的单号，无法在线查询轨迹'), { status: 409 });
  const result = await client(store).queryPath({ deliveryId, waybillId, openid: openidOf(store, order) });
  return {
    waybillId: result.waybillId || waybillId,
    deliveryId, deliveryName,
    carrier: deliveryName || order?.carrier || '',
    nodes: [...result.list].reverse().map(node => ({
      at: node.at,
      text: node.msg,
      type: node.type,
      typeName: pathTypeNames[node.type] || '运输更新',
      tone: pathTypeTone(node.type)
    }))
  };
}

/** 取消运单：作废后可以重新取号（会换一个 order_id） */
export async function cancelExpressWaybill(store, order, actor = {}) {
  const express = order?.express;
  if (!express?.waybillId) throw Object.assign(new Error('该订单没有可取消的运单'), { status: 409 });
  await client(store).cancelWaybill({
    orderId: express.expressOrderId || order.id,
    deliveryId: express.deliveryId,
    waybillId: express.waybillId,
    openid: openidOf(store, order)
  });
  const history = Array.isArray(order.expressHistory) ? order.expressHistory : [];
  const next = {
    ...order,
    carrier: '', trackingNo: '',
    express: null,
    expressHistory: [...history, { ...express, cancelledAt: new Date().toISOString(), cancelledBy: text(actor.subject) || 'admin' }]
  };
  store.saveOrder(next);
  store.audit(actor.subject, '取消运单 ' + express.waybillId, 'orders/' + order.id);
  return { order: next };
}

/** 给前端/会员看的运单摘要（不暴露 biz_id、expressOrderId 这类内部编码） */
export function expressSummary(order) {
  const express = order?.express;
  const waybillId = text(express?.waybillId) || text(order?.trackingNo);
  if (!waybillId) return null;
  return {
    carrier: text(express?.deliveryName) || text(order?.carrier),
    waybillId,
    deliveryId: text(express?.deliveryId),
    online: Boolean(express?.waybillId)
  };
}
