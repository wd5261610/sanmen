/**
 * 特惠套餐权益包：一次购买、多处多次核销。
 *
 * 与现有自提核销的分工：
 *   - 海鲜礼盒仍是「整单一次提货」，走 `pickup.mjs` 的老链路，订单完成与积分发放也在那里；
 *   - 旅游券是套餐的附加服务，独立成包，在酒店 / 餐厅 / 码头分别核销，
 *     **不参与**订单状态与积分结算，避免「一张餐券没用完，订单挂一年、积分一直不发」。
 *
 * 三层结构（一单 4 张券，每张券 3 类权益）：
 *   bundle   一单一包，快照下单时的模板参数，后台改模板不影响已售
 *   ticket   一张旅游券 = 一个码，可分别交给不同的人出示
 *   item     最小核销单元，带 totalQty/usedQty，餐券要分 5 次核
 *
 * 有效期：付款日 + 模板 validDays（默认 365 天），到期未用自动作废。
 * 券码前缀 `HBXPKG:` 与自提码 `HBXPICKUP:` 分离，扫错入口直接报错，不会误核。
 */
import { randomBytes } from 'node:crypto';
import { fail } from './domain.mjs';
import { isSpecialPackageItem } from './special-package.mjs';
import { fulfillmentConfirmedAt } from './order-lifecycle.mjs';
import { sendExpireNotice } from './package-notify.mjs';

const now = () => new Date().toISOString();
const day = 86400000;

/** 权益类型：后台场所的「可核范围」按这里的键配 */
export const entitlementKinds = Object.freeze({ 'hotel-bed': '酒店床位', meal: '餐券', fishing: '捕鱼券' });
export const entitlementKindLabels = entitlementKinds;
/** 券面文案用的量词：「2 晚床位」「4 张餐券」 */
export const entitlementUnits = Object.freeze({ 'hotel-bed': '晚床位', meal: '张餐券', fishing: '张捕鱼券' });

/** 场所类型 → 默认可核的权益类型（后台可逐场所覆盖） */
export const venueDefaultKinds = Object.freeze({
  hotel: ['hotel-bed'],
  restaurant: ['meal'],
  boat: ['fishing'],
  warehouse: ['hotel-bed', 'meal', 'fishing'],
  store: ['hotel-bed', 'meal', 'fishing']
});
export const venueTypeLabels = Object.freeze({ hotel: '度假酒店', restaurant: '餐厅', boat: '渔船码头', warehouse: '总仓', store: '门店' });

/**
 * 没绑模板时的兜底：**不生成任何旅游券**。
 *
 * 为什么不给个「4 张券」的甜缺省：现有 16888 / 13388 两个套餐并不含旅游服务，
 * 一旦按缺省自动发券，会员拿着 4 张码去酒店核不了，等于开空头支票。
 * 所以旅游券必须由运营显式建模板并在商品上绑定，才会开始发放。
 */
export const packageDefaults = Object.freeze({ ticketCount: 0, bedNights: 2, mealCount: 5, fishingCount: 1, validDays: 365 });

const int = (value, fallback) => { const n = Number(value); return Number.isInteger(n) && n >= 0 ? n : fallback; };
/**
 * 明细第四列的单价：留空返回 null（回落场所缺省价），写错返回 NaN 交给保存校验拦。
 * 不能直接用 int()——它把空字符串当成 0，会把「没填」静悄悄变成「免费」。
 */
const optionalCents = cell => {
  const text = String(cell ?? '').trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : NaN;
};

/** 权益行的类型别名：运营在后台手写时常用中文 */
const kindAlias = Object.freeze({
  '床位': 'hotel-bed', '酒店床位': 'hotel-bed', '住宿': 'hotel-bed', 'bed': 'hotel-bed', 'hotelbed': 'hotel-bed',
  '餐券': 'meal', '餐': 'meal', '吃饭': 'meal',
  '捕鱼券': 'fishing', '捕鱼': 'fishing', '钓鱼': 'fishing'
});

/**
 * 解析模板的「权益明细」文本。
 *
 * 业务上「5 张餐券」并不都是一样的券：4 张在酒店餐厅核、1 张在合作饭店核。
 * 所以每张券的权益按行描述，行内可以指定核销点，不指定就是「不限场所」。
 *
 * 行格式：`类型,数量,核销点[,单价分]`（一行一项）
 *   hotel-bed,2,海景度假酒店,30000
 *   meal,4,海景度假酒店,5000
 *   meal,1,渔家小馆,4000
 *   fishing,1,渔船码头
 * 场所可写名称或 ID，多个用 `|` 分隔；数量为 0 的行自动忽略。
 *
 * 第四列是**这一项的结算单价**（分），可留空——留空即回落核销点上的缺省价。
 * 单价必须挂在项上而不是场所上：同一个酒店，A 套餐的床位按 400 结、B 套餐按 200 结，
 * 挂场所就只能择一；挂项则各算各的，且生成时快照，事后调价不影响已售出的券。
 *
 * 同一种类型出现多次时，第二行起 key 加序号（meal / meal-2），
 * 这样第一行的权益项 ID 仍是 `<券ID>:meal`，与历史数据完全兼容。
 */
export function templateItemSpecs(source, venues = []) {
  const text = String(source?.itemLines || '').trim();
  const byId = new Map(venues.map(v => [v.id, v]));
  const byName = new Map(venues.map(v => [v.name, v]));
  const counters = new Map();
  const specs = [];
  const lines = text ? text.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
  if (!lines.length) {
    // 没填明细：按老三件展开，且不限场所——历史模板与历史订单的口径
    return [['hotel-bed', int(source?.bedNights, packageDefaults.bedNights)], ['meal', int(source?.mealCount, packageDefaults.mealCount)], ['fishing', int(source?.fishingCount, packageDefaults.fishingCount)]]
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => ({ key: kind, kind, count, venueIds: [], venueNames: [], settlePriceCents: null }));
  }
  for (const line of lines) {
    const cells = line.split(/[,，\t]/).map(cell => cell.trim());
    const raw = cells[0] || '';
    const kind = Object.hasOwn(entitlementKinds, raw) ? raw : kindAlias[raw.toLowerCase()] || kindAlias[raw];
    const count = int(cells[1], 0);
    if (!kind || count <= 0) continue;
    const names = String(cells[2] || '').split(/[|｜、]/).map(name => name.trim()).filter(Boolean);
    const venueIds = names.map(name => (byId.get(name)?.id || byName.get(name)?.id || '')).filter(Boolean);
    const seq = (counters.get(kind) || 0) + 1;
    counters.set(kind, seq);
    specs.push({ key: seq === 1 ? kind : kind + '-' + seq, kind, count, venueIds, venueNames: venueIds.map(id => byId.get(id)?.name || id), settlePriceCents: optionalCents(cells[3]) });
  }
  return specs;
}

/**
 * 保存前的格式校验：返回人话错误清单，空数组表示通过。
 *
 * 为什么要在保存时拦：明细写错导致一行都解析不出来时，订单付款后会「付了钱一张券都不发」。
 * 那种故障在支付回调里，排查成本远高于让运营在保存表单上当场改好。
 */
export function validateTemplateItems(source, venues = []) {
  const text = String(source?.itemLines || '').trim();
  if (!text) return [];
  const errors = [];
  const knownKinds = new Set([...Object.keys(entitlementKinds), ...Object.keys(kindAlias)]);
  const knownVenues = new Set(venues.flatMap(venue => [venue.id, venue.name]));
  text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).forEach((line, index) => {
    const cells = line.split(/[,，\t]/).map(cell => cell.trim());
    const rawKind = cells[0] || '';
    const kind = Object.hasOwn(entitlementKinds, rawKind) ? rawKind : kindAlias[rawKind.toLowerCase()] || kindAlias[rawKind];
    if (!knownKinds.has(rawKind)) errors.push('第 ' + (index + 1) + ' 行：类型「' + rawKind + '」无法识别，只能写 hotel-bed / meal / fishing');
    if (!(int(cells[1], 0) > 0)) errors.push('第 ' + (index + 1) + ' 行：数量必须是大于 0 的整数');
    const names = String(cells[2] || '').split(/[|｜、]/).map(name => name.trim()).filter(Boolean);
    const missing = names.filter(name => !knownVenues.has(name));
    if (missing.length) errors.push('第 ' + (index + 1) + ' 行：找不到核销点「' + missing.join('、') + '」，请先在「核销点」里建好，或直接填场所 ID');
    // 场所能不能核这类权益：4 张餐券指到「度假酒店」，而酒店默认只核床位，
    // 会员到店会直接被 403 挡回去——这种错必须在保存时就拦，不能等客人在前台站着。
    if (kind) {
      const blocked = names.map(name => venues.find(venue => venue.id === name || venue.name === name)).filter(Boolean).filter(venue => !venueAllowedKinds(venue).includes(kind));
      if (blocked.length) errors.push('第 ' + (index + 1) + ' 行：' + blocked.map(venue => '「' + venue.name + '」').join('、') + ' 不能核「' + entitlementKinds[kind] + '」，请到核销点里把「可核权益」加上 ' + kind + '，或换一个核销点');
    }
    const price = optionalCents(cells[3]);
    if (Number.isNaN(price)) errors.push('第 ' + (index + 1) + ' 行：单价格必须是不小于 0 的整数（单位：分），留空则用核销点的缺省价');
  });
  return errors;
}

/**
 * 商品对应的套餐模板。
 *
 * 商品没绑模板时用缺省值兜底——运营不建模板也能先卖，卖出的是「默认套餐」；
 * 建了模板再绑，后续新订单按模板生成。
 */
export function packageTemplateOf(store, product) {
  const row = product?.packageTemplateId ? store.get('packageTemplates', product.packageTemplateId) : null;
  const source = row || {};
  const template = {
    id: row?.id || '',
    name: row?.name || '默认套餐',
    ticketCount: int(source.ticketCount, packageDefaults.ticketCount),
    bedNights: int(source.bedNights, packageDefaults.bedNights),
    mealCount: int(source.mealCount, packageDefaults.mealCount),
    fishingCount: int(source.fishingCount, packageDefaults.fishingCount),
    validDays: int(source.validDays, packageDefaults.validDays),
    itemLines: String(source.itemLines || '')
  };
  template.items = templateItemSpecs(template, store.all('packageVenues'));
  return template;
}

export const packageCodePattern = /^HBXPKG:[a-f0-9]{40}$/;
export const packageCodeOf = token => 'HBXPKG:' + token;

/**
 * 会员端 / 场所端共用的权益项展示。
 * `remaining` 是还能核销的次数，`expired` 标记是否已过期（过期后 remaining 归零但保留原数量供对账）。
 */
function itemView(item, at) {
  const total = int(item.totalQty, 0), used = int(item.usedQty, 0);
  const expired = Boolean(item.expireAt && Date.parse(item.expireAt) <= Date.parse(at));
  const venueNames = item.venueNames || [];
  return {
    id: item.id,
    kind: item.kind,
    kindName: entitlementKinds[item.kind] || item.kind,
    totalQty: total,
    usedQty: used,
    remaining: expired ? 0 : Math.max(0, total - used),
    expiredQty: int(item.expiredQty, 0),
    expired,
    venueTypes: item.venueTypes || [],
    venueIds: item.venueIds || [],
    venueNames,
    // 场所限定要直白写在券面上：会员拿券到错的地方，前台一眼能说清该去哪儿
    scopeLabel: venueNames.length ? '仅限 ' + venueNames.join('、') : '不限核销点',
    version: item.version
  };
}

/** 券的展示状态：由服务端算，前端不再自己判断 */
function ticketStatusOf(ticket, items, at) {
  if (ticket.status === 'expired') return 'expired';
  if (items.every(i => i.usedQty >= i.totalQty)) return 'used_up';
  if (items.some(i => i.usedQty > 0)) return 'partially_used';
  if (ticket.expireAt && Date.parse(ticket.expireAt) <= Date.parse(at)) return 'expired';
  return 'valid';
}
const ticketStatusLabels = { valid: '可使用', partially_used: '部分使用', used_up: '已用完', expired: '已过期' };

/**
 * 权益包主键。
 *
 * 单套餐订单沿用订单号当主键——历史数据、历史核销流水、历史券码全都不动；
 * 一单多款套餐时每款各一个包，主键用「订单号#行号」，行号按订单 items 里的真实位置（1 基）。
 */
export function bundleIdOf(orderId, lineIndex, lineCount) {
  return lineCount > 1 ? orderId + '#' + (lineIndex + 1) : orderId;
}

/** 某订单下的全部权益包（含历史「主键=订单号」的老包），按主键自然序 */
export function bundlesOfOrder(store, orderId) {
  return store.all('entitlementBundles')
    .filter(row => row.id === orderId || String(row.id).startsWith(orderId + '#'))
    .sort((a, b) => String(a.id).localeCompare(String(b.id), 'zh', { numeric: true }));
}

/**
 * 履约确认后生成权益包，幂等。
 *
 * 2026-12-08 起改为**履约确认（自提核销 / 配送签收）才发券**，付款成功不再提前发。
 * 用户口径：所有权益的生效时点统一是履约确认，付款只代表钱到账。
 * 有效期仍从**付款日**起算（券面一直写「付款成功后 N 天」），不因晚核销而延长。
 *
 * 一单可能有多款套餐（比如 13800 + 9888 一起下单），**按商品行各发各的**，
 * 每行张数 = 模板张数 × 该行件数（买 2 件发 8 张）。
 * 挂三处兜底：履约确认当场生成、会员打开权益页时补、每日巡检补。
 * 任何一处漏了都不会让会员的券凭空消失。
 */
export function ensureEntitlements(store, order, options = {}) {
  if (!order || order.source === 'synthetic') return null;
  // 单套餐订单：主键就是订单号，已发过直接返回（历史订单也走这条路，不会重复补发）
  const legacy = store.get('entitlementBundles', order.id);
  if (legacy) return legacy;
  // 履约确认前不发券：付款、发货都还不算交付，货到会员手里才生效
  const fulfilledAt = fulfillmentConfirmedAt(order);
  if (!fulfilledAt || !order.paymentAt || ['unpaid', 'cancelled', 'refunded'].includes(order.state)) return null;
  const lines = (order.items || []).map((item, index) => ({ item, index })).filter(row => isSpecialPackageItem(row.item));
  if (!lines.length) return null;
  const at = options.now || now();
  let first = null;
  for (const { item, index } of lines) {
    const bundleId = bundleIdOf(order.id, index, lines.length);
    const done = store.get('entitlementBundles', bundleId);
    if (done) { first = first || done; continue; }
    const product = store.get('products', item.productId, true) || { name: item.name };
    const template = packageTemplateOf(store, product);
    if (!template.ticketCount) continue;
    const quantity = Math.max(1, int(item.quantity, 1));
    // 一件一单 4 张，两件就是 8 张：按件数翻倍，不是「每单固定 4 张」
    const ticketCount = template.ticketCount * quantity;
    const paidAt = Date.parse(order.paymentAt);
    const expireAt = new Date((Number.isFinite(paidAt) ? paidAt : Date.parse(fulfilledAt)) + template.validDays * day).toISOString();
    const bundle = store.transaction(() => {
      // 事务内二次确认，避免支付回调与会员读页并发各建一份
      const again = store.get('entitlementBundles', bundleId);
      if (again) return again;
      const saved = store.put('entitlementBundles', bundleId, {
        orderId: order.id, bundleId, lineIndex: index,
        memberId: order.memberId, productId: product.id || item.productId, productName: product.name || item.name,
        skuId: item.skuId || '', skuName: item.skuName || '', quantity,
        templateId: template.id, templateName: template.name, ticketCount,
        bedNights: template.bedNights, mealCount: template.mealCount, fishingCount: template.fishingCount,
        validDays: template.validDays, issuedAt: fulfilledAt, expireAt, status: 'issued', source: 'local',
        // 快照权益明细：后台事后改模板（比如把 1 张餐券改到别家饭店）不影响已售出的券
        itemsSpec: template.items.map(spec => ({ key: spec.key, kind: spec.kind, count: spec.count, venueIds: spec.venueIds, venueNames: spec.venueNames, settlePriceCents: spec.settlePriceCents }))
      });
      for (let seq = 1; seq <= ticketCount; seq += 1) {
        const ticketId = bundleId + '#' + seq;
        store.put('entitlementTickets', ticketId, {
          bundleId, orderId: order.id, memberId: order.memberId, seq,
          token: randomBytes(20).toString('hex'), status: 'valid', expireAt, source: 'local'
        });
        for (const spec of template.items) {
          store.put('entitlementItems', ticketId + ':' + spec.key, {
            ticketId, bundleId, orderId: order.id, memberId: order.memberId,
            kind: spec.kind, totalQty: spec.count, usedQty: 0, expiredQty: 0, expireAt,
            venueIds: spec.venueIds, venueNames: spec.venueNames,
            settlePriceCents: spec.settlePriceCents,
            venueTypes: Object.entries(venueDefaultKinds).filter(([, kinds]) => kinds.includes(spec.kind)).map(([type]) => type),
            source: 'local'
          });
        }
      }
      store.audit(options.actor?.subject || 'automatic', '生成特惠套餐权益包：' + ticketCount + ' 张旅游券', order.id + ' / ' + (product.name || item.name || ''));
      return saved;
    });
    first = first || bundle;
  }
  return first;
}

/**
 * 同一张券里同类型的多行（4 张酒店餐券 + 1 张饭店餐券）必须稳定排序。
 * store.all 是按 updated DESC 返回的，同一毫秒生成的多行顺序不定，
 * 会员端每次打开、店员扫码看到的顺序都可能变——按「类型顺序 + ID」固定下来。
 */
const itemKindOrder = Object.keys(entitlementKinds);
const sortItemRows = rows => rows.slice().sort((a, b) => (itemKindOrder.indexOf(a.kind) - itemKindOrder.indexOf(b.kind)) || String(a.id).localeCompare(String(b.id)));

/** 券的完整视图（会员端用，带码） */
function ticketView(store, ticket, at, includeCode) {
  const items = store.all('entitlementItems').filter(i => i.ticketId === ticket.id);
  // 同类型的多行（4 张酒店餐券 + 1 张饭店餐券）按 ID 稳定排，会员每次打开顺序都一样
  const views = sortItemRows(items.map(i => itemView(i, at)));
  const status = ticketStatusOf(ticket, items, at);
  return {
    id: ticket.id, seq: ticket.seq, status, statusName: ticketStatusLabels[status],
    expireAt: ticket.expireAt, items: views,
    quantity: views.reduce((n, i) => n + i.totalQty, 0),
    remaining: views.reduce((n, i) => n + i.remaining, 0),
    ...(includeCode ? { redemptionCode: packageCodeOf(ticket.token) } : {})
  };
}

/**
 * 会员端权益包：一次付款下的全部凭证。
 *
 * 一单多款套餐时这里把几个包**合并成一份视图**（会员看到的是「这一单我有哪些券」），
 * 同时用 `bundles` 保留分组，券面上的 `title` 会带套餐名，避免两包都从「旅游券 1」重新编号看不出区别。
 */
export function entitlementsForOrder(store, orderId, actor) {
  const order = store.order(orderId);
  if (!order || actor?.role === 'member' && order.memberId !== actor.subject) fail('订单不存在', 404);
  if (actor?.role === 'member') ensureEntitlements(store, order);
  const bundles = bundlesOfOrder(store, orderId);
  if (!bundles.length) {
    // 未付款/已退款/非套餐单：明确告知，前端据此不显示入口
    const line = (order.items || []).find(i => isSpecialPackageItem(i));
    return { available: false, reason: !line ? '该订单不含特惠套餐' : order.state === 'refunded' ? '订单已退款，权益已作废' : !order.paymentAt ? '订单尚未完成付款' : '完成核销 / 签收后发放旅游券', tickets: [] };
  }
  const at = now();
  const multi = bundles.length > 1;
  const tickets = bundles.flatMap(bundle => store.all('entitlementTickets')
    .filter(t => t.bundleId === bundle.id)
    .sort((a, b) => a.seq - b.seq)
    .map(t => ({
      ...ticketView(store, t, at, true),
      bundleId: bundle.id, productName: bundle.productName,
      title: multi ? bundle.productName + ' · 券 ' + t.seq : '旅游券 ' + t.seq,
      multiBundle: multi
    })));
  const remaining = tickets.reduce((n, t) => n + t.remaining, 0);
  const expireAt = tickets.reduce((min, t) => (!min || String(t.expireAt) < String(min) ? t.expireAt : min), '');
  const daysLeft = expireAt ? Math.ceil((Date.parse(expireAt) - Date.parse(at)) / day) : 0;
  // 券面「每张含什么」按下单时的快照拼，后台后来改模板也不会把已售的说明改掉
  const itemSummary = [...new Set(bundles.map(bundle => {
    const spec = bundle.itemsSpec && bundle.itemsSpec.length
      ? bundle.itemsSpec
      : [
        { kind: 'hotel-bed', count: int(bundle.bedNights, 0), venueNames: [] },
        { kind: 'meal', count: int(bundle.mealCount, 0), venueNames: [] },
        { kind: 'fishing', count: int(bundle.fishingCount, 0), venueNames: [] }
      ].filter(row => row.count > 0);
    return spec.map(row => row.count + ' ' + (entitlementUnits[row.kind] || row.kind) + ((row.venueNames || []).length ? '（仅 ' + row.venueNames.join('、') + '）' : '')).join('、');
  }))].join('；');
  return {
    available: true, orderId,
    productName: multi ? bundles[0].productName + ' 等 ' + bundles.length + ' 款套餐' : bundles[0].productName,
    templateName: multi ? bundles.length + ' 个模板' : bundles[0].templateName,
    issuedAt: bundles.reduce((min, b) => (!min || String(b.issuedAt) < String(min) ? b.issuedAt : min), ''),
    expireAt, validDays: int(bundles[0].validDays, 0),
    ticketCount: tickets.length,
    status: bundles.every(b => b.status === 'closed') ? 'closed' : 'issued',
    totalQuantity: tickets.reduce((n, t) => n + t.quantity, 0),
    remaining, daysLeft, itemSummary,
    // 提前 30 天在会员端也挂一条提示：订阅消息可能没授权，用户打开小程序一定要能看到
    reminder: remaining > 0 && daysLeft >= 0 && daysLeft <= reminderLeadDays
      ? { daysLeft, text: '权益还有 ' + daysLeft + ' 天到期，还剩 ' + remaining + ' 次未使用' }
      : null,
    bundles: bundles.map(bundle => ({
      bundleId: bundle.id, productName: bundle.productName, skuName: bundle.skuName || '', quantity: int(bundle.quantity, 1),
      templateName: bundle.templateName, ticketCount: int(bundle.ticketCount, 0), expireAt: bundle.expireAt,
      remaining: store.all('entitlementItems').filter(i => i.bundleId === bundle.id)
        .reduce((n, i) => n + Math.max(0, int(i.totalQty, 0) - int(i.usedQty, 0) - int(i.expiredQty, 0)), 0)
    })),
    tickets
  };
}

/** 会员中心的权益概览条：按**订单**汇总（一单多款套餐也只占一行），还有几张券没用完、多少天到期 */
export function entitlementSummary(store, memberId) {
  const at = Date.now();
  const atIso = new Date(at).toISOString();
  const bundles = store.all('entitlementBundles').filter(b => b.memberId === memberId);
  const byOrder = new Map();
  for (const bundle of bundles) {
    const list = byOrder.get(bundle.orderId) || [];
    list.push(bundle);
    byOrder.set(bundle.orderId, list);
  }
  const rows = [...byOrder.entries()].map(([orderId, list]) => {
    const ids = new Set(list.map(bundle => bundle.id));
    const tickets = store.all('entitlementTickets').filter(t => ids.has(t.bundleId)).map(t => ticketView(store, t, atIso, false));
    const expireAt = list.reduce((min, b) => (!min || String(b.expireAt) < String(min) ? b.expireAt : min), '');
    return {
      orderId,
      productName: list.length > 1 ? list[0].productName + ' 等 ' + list.length + ' 款套餐' : list[0].productName,
      expireAt,
      ticketCount: tickets.length,
      remaining: tickets.reduce((n, t) => n + t.remaining, 0),
      daysLeft: expireAt ? Math.ceil((Date.parse(expireAt) - at) / day) : 0,
      bundleCount: list.length,
      status: tickets.length && tickets.every(t => t.status === 'used_up') ? 'used_up' : tickets.length && tickets.every(t => t.status === 'expired') ? 'expired' : 'usable'
    };
  });
  return { total: rows.length, usable: rows.filter(r => r.status === 'usable').length, rows: rows.sort((a, b) => Date.parse(b.expireAt) - Date.parse(a.expireAt)) };
}

/** 场所账号可核的权益类型：优先用场所自配的白名单，留空按场所类型缺省 */
export function venueAllowedKinds(venue) {
  const custom = String(venue?.allowedKinds || '').split(',').map(s => s.trim()).filter(Boolean).filter(k => Object.hasOwn(entitlementKinds, k));
  return custom.length ? custom : (venueDefaultKinds[venue?.type] || []);
}

/**
 * 某个权益项能不能在这家场所核。
 *
 * 两道关，缺一不可：
 *   ① 场所白名单里有这个权益类型（酒店前台不能核餐券，除非显式开放）；
 *   ② 权益行若指定了核销点，就必须包含当前场所——
 *      这条是「4 张餐券在酒店、1 张在合作饭店」得以成立的关键，
 *      否则合作饭店会把酒店那 4 张也核掉。
 */
export function venueCanRedeem(venue, item) {
  if (!venueAllowedKinds(venue).includes(item.kind)) return false;
  const ids = item.venueIds || [];
  return !ids.length || ids.includes(venue.id);
}

const activeVenue = venue => venue && venue.status === 'normal' && venue.source !== 'synthetic';

function venueOf(store, actor) {
  if (actor?.role !== 'venue') fail('请使用核销点账号登录', 401);
  const id = store.identityVenue(actor.subject);
  const venue = id ? store.get('packageVenues', id) : null;
  if (!activeVenue(venue)) fail('核销点已停用，请联系平台', 403);
  return venue;
}

function ticketByCode(store, code) {
  const token = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  if (!packageCodePattern.test(token)) fail('券码格式不正确');
  const ticket = store.all('entitlementTickets').find(t => t.token === token.slice(7));
  if (!ticket) fail('券码无效', 404);
  return ticket;
}

/**
 * 场所扫码：返回该券在本场所**可核**的权益项。
 *
 * 不在可核范围内的权益项直接不返回，店员看不到也点不了——
 * 比返回后置灰更安全，避免误操作。
 */
export function venueInspect(store, actor, code) {
  const venue = venueOf(store, actor);
  const ticket = ticketByCode(store, code);
  const bundle = store.get('entitlementBundles', ticket.bundleId);
  if (!bundle) fail('权益包不存在', 404);
  const at = now();
  const all = sortItemRows(store.all('entitlementItems').filter(i => i.ticketId === ticket.id).map(i => itemView(i, at)));
  const items = all.filter(item => venueCanRedeem(venue, item));
  const order = store.order(ticket.orderId);
  return {
    venue: { id: venue.id, name: venue.name, type: venue.type, typeName: venueTypeLabels[venue.type] || venue.type },
    ticket: { id: ticket.id, seq: ticket.seq, expireAt: ticket.expireAt },
    orderId: ticket.orderId, productName: bundle.productName,
    memberName: order?.memberName || '', expired: Date.parse(ticket.expireAt) <= Date.parse(at),
    items: items.filter(i => i.remaining > 0 || i.usedQty > 0),
    redeemable: items.filter(i => i.remaining > 0),
    // 本场所不能核的部分只给名字，不给条码：店员知道「该去哪儿」就够了
    elsewhere: all.filter(item => !venueCanRedeem(venue, item) && item.remaining > 0).map(item => ({ kindName: item.kindName, remaining: item.remaining, scopeLabel: item.scopeLabel }))
  };
}

/**
 * 这一次核销的结算单价。
 *
 * 优先级：权益项上配的价 → 核销点的缺省价 → 0。
 * 核销发生的那一刻就把价写进流水，之后运营改模板或调场所价，都不回头改历史账——
 * 否则月底出一张结算单，金额会跟合作方当时拿着的小票对不上。
 */
export function redemptionPriceCents(item, venue) {
  const own = item?.settlePriceCents;
  if (Number.isInteger(own) && own >= 0) return own;
  return int(venue?.settlePriceCents, 0);
}

/**
 * 提交核销。
 *
 * 一次只核一个权益项的一到多份（餐券可以一次核 2 张），全程在事务里做读-改-写，
 * 并用 version 乐观锁挡住同券被两个餐厅同时核的并发。
 */
export function venueRedeem(store, actor, input) {
  return store.transaction(() => {
    const venue = venueOf(store, actor);
    const ticket = ticketByCode(store, input?.code);
    const itemId = typeof input?.itemId === 'string' ? input.itemId : '';
    const item = itemId ? store.get('entitlementItems', itemId) : null;
    if (!item || item.ticketId !== ticket.id) fail('权益项不存在', 404);
    if (!venueAllowedKinds(venue).includes(item.kind)) fail('本核销点无权核销该权益', 403);
    if ((item.venueIds || []).length && !item.venueIds.includes(venue.id)) fail('该权益只能在 ' + (item.venueNames || []).join('、') + ' 核销', 403);
    const qty = Number(input?.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 1) fail('核销数量不正确');
    if (input?.version !== undefined && Number(input.version) !== Number(item.version)) fail('该券已被更新，请重新扫码', 409);
    const at = now();
    // 两重判过期：券已置 expired（巡检扫过），或时间已过有效期（巡检还没跑到）。
    // 只看时间会漏掉「巡检已作废但时钟回拨」的情形，只看状态又会漏掉当天到期的券。
    if (ticket.status === 'expired' || item.expiredQty > 0 || Date.parse(item.expireAt || ticket.expireAt) <= Date.parse(at)) fail('该券已过期，无法核销', 409);
    const total = int(item.totalQty, 0), used = int(item.usedQty, 0);
    if (qty > total - used) fail('剩余次数不足，本项还能核销 ' + (total - used) + ' 次', 409);
    const saved = store.put('entitlementItems', item.id, { ...item, usedQty: used + qty, lastRedeemedAt: at }, item.version);
    const redemption = store.put('entitlementRedemptions', store.id('redeem-'), {
      itemId: item.id, ticketId: ticket.id, bundleId: item.bundleId, orderId: item.orderId, memberId: item.memberId,
      kind: item.kind, qty, venueId: venue.id, venueName: venue.name, venueType: venue.type,
      priceCents: redemptionPriceCents(item, venue),
      operator: actor.subject, at, code: packageCodeOf(ticket.token)
    });
    // 券的全部权益都用完就把券置成 used_up，会员端一眼能看出来哪张已用完
    const siblings = store.all('entitlementItems').filter(i => i.ticketId === ticket.id);
    if (siblings.every(i => i.usedQty >= i.totalQty)) store.put('entitlementTickets', ticket.id, { ...ticket, status: 'used_up', usedUpAt: at }, ticket.version);
    const remainBundle = store.all('entitlementItems').filter(i => i.bundleId === item.bundleId);
    if (remainBundle.every(i => i.usedQty >= i.totalQty)) store.put('entitlementBundles', item.bundleId, { ...store.get('entitlementBundles', item.bundleId), status: 'closed', closedAt: at });
    store.audit(actor.subject, '套餐权益核销：' + (entitlementKinds[item.kind] || item.kind) + ' × ' + qty, ticket.orderId);
    return {
      redemptionId: redemption.id, itemId: item.id, kind: item.kind, kindName: entitlementKinds[item.kind] || item.kind,
      qty, usedQty: saved.usedQty, totalQty: saved.totalQty, remaining: saved.totalQty - saved.usedQty,
      venueName: venue.name, at
    };
  });
}

/**
 * 每日过期扫描：把到期未用完的券置为 expired，并记下作废数量。
 *
 * `expiredQty` 是「已收钱但没交付服务」的释放量，核销报表与财务对账都要看它。
 */
export function expireEntitlements(store, options = {}) {
  const at = options.now || now();
  const result = { tickets: 0, items: 0, units: 0 };
  for (const ticket of store.all('entitlementTickets')) {
    if (ticket.status === 'expired' || ticket.status === 'used_up') continue;
    if (!ticket.expireAt || Date.parse(ticket.expireAt) > Date.parse(at)) continue;
    store.transaction(() => {
      let units = 0;
      for (const item of store.all('entitlementItems').filter(i => i.ticketId === ticket.id)) {
        const left = Math.max(0, int(item.totalQty, 0) - int(item.usedQty, 0));
        if (left > 0) { store.put('entitlementItems', item.id, { ...item, expiredQty: int(item.expiredQty, 0) + left, expiredAt: at }, item.version); result.items += 1; units += left; }
      }
      store.put('entitlementTickets', ticket.id, { ...ticket, status: 'expired', expiredAt: at }, ticket.version);
      result.tickets += 1; result.units += units;
    });
  }
  if (result.tickets) store.audit(options.actor?.subject || 'automatic', '特惠套餐权益到期作废：' + result.tickets + ' 张券，' + result.units + ' 次权益', 'entitlement-expire');
  return result;
}

/**
 * 后台核销工作台：按场所、权益类型、时段看核销次数与待结算金额。
 *
 * 合作方按**核销次数**结算，所以这里是「次数 × 场所单价」的口径，
 * 不是订单金额分成。
 */
export function entitlementWorkspace(store, params = new URLSearchParams()) {
  const date = value => value ? new Date(value).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
  const today = date(Date.now());
  const start = params.get('start') || today.slice(0, 7) + '-01';
  const end = params.get('end') || today;
  const within = value => { const d = date(value); return d >= start && d <= end; };
  const redemptions = store.all('entitlementRedemptions');
  const inRange = redemptions.filter(r => within(r.at));
  const venues = store.all('packageVenues').filter(v => v.source !== 'synthetic');
  // 单价跟着权益项走：每条流水带着核销当时的价格，缺价的历史流水才回落场所缺省价
  const priceOfRow = (row, venue) => (Number.isInteger(row.priceCents) && row.priceCents >= 0 ? row.priceCents : int(venue.settlePriceCents, 0));
  const rows = venues.map(venue => {
    const list = inRange.filter(r => r.venueId === venue.id);
    const count = list.reduce((n, r) => n + int(r.qty, 0), 0);
    const byKind = Object.keys(entitlementKinds).map(kind => {
      const sub = list.filter(r => r.kind === kind);
      const subCount = sub.reduce((n, r) => n + int(r.qty, 0), 0);
      return { kind, kindName: entitlementKinds[kind], count: subCount, amountCents: sub.reduce((n, r) => n + int(r.qty, 0) * priceOfRow(r, venue), 0) };
    }).filter(k => k.count > 0);
    return {
      id: venue.id, name: venue.name, type: venue.type, typeName: venueTypeLabels[venue.type] || venue.type,
      status: venue.status, allowedKinds: venueAllowedKinds(venue).join(','),
      count, amountCents: byKind.reduce((n, k) => n + k.amountCents, 0), settlePriceCents: int(venue.settlePriceCents, 0),
      byKind
    };
  });
  const bundles = store.all('entitlementBundles');
  const items = store.all('entitlementItems');
  const reminders = store.all('packageReminders').filter(row => row.source !== 'synthetic');
  const totals = {
    bundles: bundles.length,
    tickets: store.all('entitlementTickets').length,
    redeemedUnits: inRange.reduce((n, r) => n + int(r.qty, 0), 0),
    outstandingUnits: items.reduce((n, i) => n + Math.max(0, int(i.totalQty, 0) - int(i.usedQty, 0) - int(i.expiredQty, 0)), 0),
    expiredUnits: items.reduce((n, i) => n + int(i.expiredQty, 0), 0),
    reminders: reminders.length,
    remindersInApp: reminders.filter(row => row.status !== 'sent').length
  };
  return {
    start, end, totals, venues: rows,
    recent: inRange.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 100).map(r => ({
      id: r.id, at: r.at, kind: r.kind, kindName: entitlementKinds[r.kind] || r.kind, qty: r.qty,
      venueName: r.venueName, venueType: r.venueType, orderId: r.orderId, operator: r.operator
    })),
    // 到期提醒名单：status=sent 说明订阅消息已送达；其余需要运营人工补一遍
    reminders: reminders.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 100).map(row => ({
      orderId: row.orderId, productName: row.productName, daysLeft: row.daysLeft, remaining: row.remaining,
      expireAt: row.expireAt, channel: row.channel, status: row.status, reason: row.reason || '', at: row.at
    }))
  };
}

/** 场所账号能看到的核销流水（只看自己，不含订单金额与会员联系方式） */
export function venueRedemptions(store, actor, params = new URLSearchParams()) {
  const venue = venueOf(store, actor);
  const limit = Math.min(Math.max(Number(params.get('limit')) || 50, 1), 200);
  return store.all('entitlementRedemptions').filter(r => r.venueId === venue.id)
    .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit)
    .map(r => ({ id: r.id, at: r.at, kind: r.kind, kindName: entitlementKinds[r.kind] || r.kind, qty: r.qty, orderId: r.orderId, operator: r.operator }));
}

/**
 * 整单退款时作废旅游券。
 *
 * 只作废**还没核销**的部分：已经住过酒店、吃过的餐，会员确实享受了服务，
 * 那部分不退也不回收；未用的置为作废并计入 expiredQty，和自然过期同一条统计口径。
 */
export function voidEntitlements(store, orderId, actor, reason = '订单退款') {
  const bundles = bundlesOfOrder(store, orderId);
  if (!bundles.length) return { tickets: 0, units: 0 };
  const at = now();
  let tickets = 0, units = 0;
  // 一单多款套餐时几个包一起作废，漏一个就会退款后还能核销
  for (const bundle of bundles) {
    for (const ticket of store.all('entitlementTickets').filter(t => t.bundleId === bundle.id && t.status !== 'expired')) {
      let left = 0;
      for (const item of store.all('entitlementItems').filter(i => i.ticketId === ticket.id)) {
        const remain = Math.max(0, int(item.totalQty, 0) - int(item.usedQty, 0) - int(item.expiredQty, 0));
        if (!remain) continue;
        store.put('entitlementItems', item.id, { ...item, expiredQty: int(item.expiredQty, 0) + remain, voidedAt: at }, item.version);
        left += remain;
      }
      store.put('entitlementTickets', ticket.id, { ...ticket, status: 'expired', expiredAt: at, voidReason: reason }, ticket.version);
      tickets += 1; units += left;
    }
    store.put('entitlementBundles', bundle.id, { ...bundle, status: 'closed', closedAt: at, voidReason: reason });
  }
  store.audit(actor?.subject || 'automatic', '订单退款作废套餐权益：' + tickets + ' 张券，' + units + ' 次权益', orderId);
  return { tickets, units };
}

/**
 * 到期提醒：有效期前 30 天推一次。
 *
 * 为什么是 30 天：套餐含住宿，会员要提前订房与请假；少于 30 天再提醒，
 * 客人往往来不及安排，券就白作废了。
 *
 * 只提醒「还有没用完的券」——已经住完吃完的会员不需要被打扰。
 * 幂等键是「权益包 + 30」，每日巡检重复跑也只发一次。
 * 推送走订阅消息，没配模板或会员没授权就降级为站内提醒（会员端横幅），
 * 记录同样落库，运营能在后台看到谁没提醒到、再人工补一遍。
 */
export const reminderLeadDays = 30;

export function remindExpiringEntitlements(store, options = {}) {
  const at = options.now || now();
  const stats = { due: 0, created: 0 };
  for (const bundle of store.all('entitlementBundles')) {
    if (bundle.status === 'closed' || bundle.remind30At) continue;
    const left = Date.parse(bundle.expireAt) - Date.parse(at);
    if (!Number.isFinite(left) || left <= 0 || left > reminderLeadDays * day) continue;
    const items = store.all('entitlementItems').filter(i => i.bundleId === bundle.id);
    const remaining = items.reduce((sum, i) => sum + Math.max(0, int(i.totalQty, 0) - int(i.usedQty, 0) - int(i.expiredQty, 0)), 0);
    if (remaining <= 0) continue;
    stats.due += 1;
    // 提醒键用「包」而不是「订单」：一单多款套餐要各提醒各的
    const id = bundle.id + ':30';
    if (store.get('packageReminders', id)) continue;
    const daysLeft = Math.max(1, Math.ceil(left / day));
    store.put('packageReminders', id, {
      bundleId: bundle.id, orderId: bundle.orderId, memberId: bundle.memberId,
      productName: bundle.productName, daysLeft, remaining, expireAt: bundle.expireAt,
      leadDays: reminderLeadDays, channel: 'in-app', status: 'queued', at
    });
    store.put('entitlementBundles', bundle.id, { ...bundle, remind30At: at });
    stats.created += 1;
    // 发送不阻塞巡检：微信接口慢或失败都不该拖住其他权益任务
    if (options.deliver !== false) {
      const notice = { memberId: bundle.memberId, orderId: bundle.orderId, productName: bundle.productName, daysLeft, remaining, expireAt: bundle.expireAt };
      void sendExpireNotice(store, notice).then(result => {
        const current = store.get('packageReminders', id);
        if (!current) return;
        store.put('packageReminders', id, { ...current, channel: result.channel, status: result.sent ? 'sent' : 'in-app', reason: result.reason || '', sentAt: now() });
      }).catch(() => { /* 记录已落库，发送失败留给运营人工补 */ });
    }
  }
  if (stats.created) store.audit(options.actor?.subject || 'automatic', '套餐权益到期提醒：' + stats.created + ' 个权益包', 'entitlement-remind');
  return stats;
}

/**
 * 每日巡检：补生成漏掉的权益包 + 到期提醒 + 到期作废。
 *
 * 补生成那一步是兜底——支付回调、收银台、会员读页三处都会生成，正常不会留到这里；
 * 只有在回调丢失或那一刻事务异常时才靠它把券补出来，不能让会员付了钱没券。
 */
export function runPackageEntitlements(store, options = {}) {
  const at = new Date(Number(options.now) || Date.now()).toISOString();
  const result = { created: 0, reminded: 0, expiredTickets: 0, expiredUnits: 0 };
  for (const order of store.orders()) {
    const lines = (order.items || []).filter(isSpecialPackageItem);
    if (!lines.length) continue;
    if (!order.paymentAt || ['unpaid', 'cancelled', 'refunded'].includes(order.state)) continue;
    // 一单多款套餐要各一个包：包数够了才跳过，否则补发缺的那几行
    const before = bundlesOfOrder(store, order.id).length;
    if (before >= lines.length) continue;
    try {
      ensureEntitlements(store, order, { now: at, actor: options.actor });
      result.created += Math.max(0, bundlesOfOrder(store, order.id).length - before);
    } catch { /* 单笔失败不阻断整轮巡检，下一轮再来 */ }
  }
  result.reminded = remindExpiringEntitlements(store, { now: at, actor: options.actor, deliver: options.deliver }).created;
  const expired = expireEntitlements(store, { now: at, actor: options.actor });
  result.expiredTickets = expired.tickets;
  result.expiredUnits = expired.units;
  return result;
}
