/**
 * 会员身份：普通会员 / 商家会员
 *
 * 业务口径（2026-11-14 与负责人确认）：
 *   「商家会员」= 与我们签订合同、并在平台上架商品卖货的商家，不是「买过东西的人」。
 *   四个板块任一满足即算：好物优选（商城店铺）、线下门店、易货交易、拼团。
 *   判据取「名下有对外在售商品」——合同是线下签的，系统内可验证的事实只有
 *   「他有商家身份记录（店铺 / 易货商户 / 门店店主）」+「上面确实挂着在售商品」。
 *
 * 三条硬规则：
 *   1. 只升不降：自动判定只在满足条件时升级，商品全部下架也不自动降级（身份是状态，不是瞬时值）。
 *   2. 自动优先：后台手动改成普通会员会立即生效，但商家之后再有上架动作（新事件晚于手动时间），
 *      自动规则仍会把他升回商家会员。
 *   3. 编号不动：memberId 是唯一索引与登录/邀请链的锚点，一律不改写；商家标识只在展示层追加。
 */
// 故意不依赖 domain.mjs：本模块会被 domain / platform-management / offline-stores 三处引用，
// 反向依赖会形成循环导入。错误对象只带 status，和 domain.fail 的行为对齐。
import { accountScale } from './account-amount.mjs';

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export const memberTypes = ['normal', 'merchant'];
export const memberTypeLabels = { normal: '普通会员', merchant: '商家会员' };
/** 会员ID 后追加的身份标识，前端用独立徽标元素渲染，复制出去的仍是纯编号 */
export const merchantBadge = '商家';
/** 四个板块的机器名与中文名，顺序即后台展示顺序 */
export const merchantChannels = { discover: '好物优选', store: '线下门店', barter: '易货交易', group: '拼团' };

export const memberTypeOf = member => member?.memberType === 'merchant' ? 'merchant' : 'normal';
export const isMerchantMember = member => memberTypeOf(member) === 'merchant';
export const channelLabel = channel => merchantChannels[channel] || channel;

/**
 * 身份决定抵扣券怎么分桶（2026-11-29 v2，负责人定稿）：
 *   普通会员在易货专区只能花抵扣券的一半 → 一半是「易货专用券」、一半是「通用抵扣券」；
 *   商家会员在易货专区可以花全部 → 全部并到「通用抵扣券」（这样他在别的板块也能花）。
 *
 * 这条规则放在本模块：入账拆分（voucher-buckets.creditPlan）、降级重新拆分、
 * 升级合并都从这里取，避免同一个 50% 在两个文件里各写一遍。
 */
export const barterShareBps = 5000;

/** 按身份把一笔抵扣券（单位：万分之一元）拆到两个桶，两桶之和恒等于入参 */
export function voucherBucketsFor(memberType, totalUnits) {
  const total = Math.max(0, Math.round(Number(totalUnits) || 0));
  if (memberType === 'merchant') return { barter: 0, general: total };
  const barter = Math.floor(total * barterShareBps / 10000);
  return { barter, general: total - barter };
}

/**
 * 身份切换时写入的两桶字段：**总额不变，只重新分摊**。
 *
 *   - 降级为普通会员：按当时的抵扣券余额 50/50 拆，易货专区不会立刻变成 0 可用；
 *   - 升级为商家会员：易货专用券并进通用券，立刻可以在所有板块花。
 *
 * 以 members.electronic（总额）为准，而不是以两个桶当前之和为准——
 * 后台直写、历史数据都可能让两桶和总额漂移，这里顺手按总额校正回来。
 */
export function voucherBucketFields(member, memberType) {
  const total = Math.max(0, Math.round(Number(member?.electronic || 0) * accountScale));
  const split = voucherBucketsFor(memberType, total);
  return { electronicBarter: split.barter / accountScale, electronicGeneral: split.general / accountScale };
}

/** 纯文本场景（客服备注、导出）用的带标识编号；界面请用徽标，不要用这个 */
export const memberIdLabel = member => {
  const id = String(member?.memberId || '');
  return id && isMerchantMember(member) ? id + ' ' + merchantBadge : id;
};

const onSale = row => String(row?.status || '') === 'normal';
const alive = row => row && String(row.status || '') !== 'exited';

/**
 * 商家身份证据：该会员名下、确实有在售商品的经营载体。
 * 返回空数组 = 不满足商家条件（不代表要降级，见「只升不降」）。
 *
 * cache 可选，批量重算时传入预建索引，避免每位会员都全表扫一遍。
 *   { productsByShop, productsByMerchant, offlineProductsByStore, activitiesByShop, merchantsByMember, storesByOwner, shopsByOwner }
 */
export function merchantEvidence(store, memberId, cache = {}) {
  if (!memberId) return [];
  const products = cache.products || store.all('products');
  const offlineProducts = cache.offlineProducts || store.all('offlineProducts');
  const shopsByOwner = cache.shopsByOwner || groupBy(store.all('platformShops'), row => row.ownerId);
  const merchantsByMember = cache.merchantsByMember || groupBy(store.all('barterMerchants'), row => row.memberId);
  const storesByOwner = cache.storesByOwner || groupBy(store.all('stores'), row => row.ownerMemberId);
  const productsByShop = cache.productsByShop || groupBy(products, row => row.shopId);
  const productsByMerchant = cache.productsByMerchant || groupBy(products, row => row.barterMerchantId);
  const offlineProductsByStore = cache.offlineProductsByStore || groupBy(offlineProducts, row => row.storeId);
  const activitiesByShop = cache.activitiesByShop || groupBy(store.all('platformLotteries'), row => row.shop_id);

  const rows = [];
  // 好物优选 / 商城店铺：店铺正常 + 有在售商品
  for (const shop of shopsByOwner.get(memberId) || []) {
    if (shop.status !== 'normal') continue;
    const listing = (productsByShop.get(shop.id) || []).filter(onSale);
    if (!listing.length) continue;
    rows.push({ channel: 'discover', refId: shop.id, refName: shop.shopname || '商城店铺', listing: listing.length });
    // 拼团：同一批店铺商品被拼团活动引用，才算「在拼团上卖」
    const activities = (activitiesByShop.get(shop.id) || []).filter(row => row.state === 'normal');
    if (activities.length) rows.push({ channel: 'group', refId: activities[0].id, refName: activities[0].name || '拼团活动', listing: activities.length });
  }
  // 易货交易：商户未退出 + 归属该商户的易货商品在售
  for (const merchant of merchantsByMember.get(memberId) || []) {
    if (!alive(merchant)) continue;
    const listing = (productsByMerchant.get(merchant.id) || []).filter(onSale);
    if (!listing.length) continue;
    rows.push({ channel: 'barter', refId: merchant.id, refName: merchant.name || '易货商户', listing: listing.length });
  }
  // 线下门店：本人是店主 + 门店正常 + 门店商品在售
  for (const shop of storesByOwner.get(memberId) || []) {
    if (shop.status !== 'normal') continue;
    const listing = (offlineProductsByStore.get(shop.id) || []).filter(onSale);
    if (!listing.length) continue;
    rows.push({ channel: 'store', refId: shop.id, refName: shop.name || '线下门店', listing: listing.length });
  }
  return dedupe(rows);
}

function groupBy(rows, keyOf) {
  const map = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

// 同一店铺可能挂在多个拼团活动下，渠道证据只保留首条，避免后台出现重复行
function dedupe(rows) {
  const seen = new Set();
  return rows.filter(row => {
    const key = row.channel + '/' + row.refId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function canBeMerchant(store, memberId, cache) {
  return merchantEvidence(store, memberId, cache).length > 0;
}

const timeOf = value => {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? time : 0;
};

/** 手动改回普通会员后，自动规则要不要继续生效：重算尊重人工裁决，新事件才重新判定 */
function autoBlocked(member, at, resync) {
  if (member.merchantManual !== 'normal') return false;
  if (resync) return true;
  return timeOf(at) <= timeOf(member.merchantManualAt);
}

/**
 * 自动判定：满足条件即升级为商家会员，永不自动降级。
 * 幂等：已是商家会员且渠道没变化时不写库，避免每次保存商品都把会员版本号顶上去。
 */
export function syncMerchantMember(store, memberId, options = {}) {
  const member = store.get('members', memberId);
  // 停用会员不参与判定；样本数据不写身份（导出与报表会按来源过滤）
  if (!member || member.status !== 'normal' || member.source === 'synthetic') return null;
  const at = options.at || new Date().toISOString();
  if (autoBlocked(member, at, Boolean(options.resync))) return null;
  const evidence = merchantEvidence(store, memberId, options.cache);
  if (!evidence.length) return null;
  const channels = [...new Set(evidence.map(row => row.channel))];
  // 已是商家会员、渠道没变，且券已经全部在通用桶（= 没有残留的易货专用券）才算不变；
  // 身份正确但券还散在易货专用桶的存量数据，顺手合并一次，不额外顶版本号。
  const buckets = voucherBucketFields(member, 'merchant');
  const bucketsMerged = member.electronicBarter === undefined
    || Math.round(Number(member.electronicBarter || 0) * accountScale) === 0;
  const unchanged = isMerchantMember(member)
    && channels.every(channel => (member.merchantChannels || []).includes(channel))
    && (member.merchantChannels || []).length === channels.length
    && bucketsMerged;
  if (unchanged) return null;
  const row = store.put('members', memberId, {
    ...member,
    memberType: 'merchant',
    ...buckets,
    merchantSince: member.merchantSince || at,
    merchantSource: member.merchantManual === 'merchant' ? 'manual' : 'auto',
    merchantChannels: channels,
    merchantEvidence: evidence,
    merchantRevokedAt: ''
  }, member.version);
  store.audit(options.actor || 'system', '自动升级为商家会员：' + channels.map(channelLabel).join('、')
    + (bucketsMerged ? '' : '（易货专用券已并入通用抵扣券）'), memberId);
  return row;
}

/** 后台手动设为商家会员（人工开通，不依赖是否已有在售商品） */
export function grantMerchantMember(store, memberId, input = {}) {
  const member = store.get('members', memberId);
  if (!member) fail('会员不存在', 404);
  const reason = String(input.reason || '').trim().slice(0, 500);
  if (!reason) fail('请填写手动设置的原因');
  const at = input.at || new Date().toISOString();
  const evidence = merchantEvidence(store, memberId, input.cache);
  // 升级即合并：易货专用券全部转成通用抵扣券，立刻在所有板块可用（总额不变）
  const buckets = voucherBucketFields(member, 'merchant');
  const row = store.put('members', memberId, {
    ...member,
    memberType: 'merchant',
    ...buckets,
    merchantSince: member.merchantSince || at,
    merchantSource: 'manual',
    merchantChannels: evidence.length ? [...new Set(evidence.map(item => item.channel))] : (member.merchantChannels || []),
    merchantEvidence: evidence.length ? evidence : (member.merchantEvidence || []),
    merchantManual: 'merchant',
    merchantManualAt: at,
    merchantManualBy: input.actor?.subject || '',
    merchantManualReason: reason,
    merchantRevokedAt: ''
  }, member.version);
  store.audit(input.actor?.subject || 'admin', '手动设为商家会员：' + reason, memberId);
  return row;
}

/** 后台手动改回普通会员：立即生效，之后新上架事件仍会被自动规则升回（自动优先） */
export function revokeMerchantMember(store, memberId, input = {}) {
  const member = store.get('members', memberId);
  if (!member) fail('会员不存在', 404);
  const reason = String(input.reason || '').trim().slice(0, 500);
  if (!reason) fail('请填写改回普通会员的原因');
  const at = input.at || new Date().toISOString();
  // 降级即重新拆分：按当时的抵扣券余额 50/50 拆成易货专用 / 通用，
  // 不能因为降级就让易货专区额度变成 0（总额一分不动）。
  const buckets = voucherBucketFields(member, 'normal');
  const row = store.put('members', memberId, {
    ...member,
    memberType: 'normal',
    ...buckets,
    merchantSource: '',
    merchantChannels: [],
    merchantEvidence: [],
    merchantManual: 'normal',
    merchantManualAt: at,
    merchantManualBy: input.actor?.subject || '',
    merchantManualReason: reason,
    merchantRevokedAt: at
  }, member.version);
  store.audit(input.actor?.subject || 'admin', '手动改回普通会员：' + reason, memberId);
  return row;
}

/**
 * 后台保存会员资料时的统一收口：
 * 表单里 memberType 发生变化就按手动设置处理（留痕 + 记原因），没变化则原样不动，
 * 防止通用表单把 merchantSince / merchantChannels 这些派生字段冲掉。
 * 返回新的会员行；没有身份变化时返回 null，由调用方沿用刚保存的那一行。
 */
export function applyMemberTypeInput(store, memberId, input, old, actor) {
  const wanted = memberTypes.includes(input?.memberType) ? input.memberType : memberTypeOf(old);
  const reason = String(input?.reason || '').trim().slice(0, 500) || '后台会员管理设置';
  if (wanted === 'merchant' && !isMerchantMember(old)) return grantMerchantMember(store, memberId, { actor, reason });
  if (wanted === 'normal' && isMerchantMember(old)) return revokeMerchantMember(store, memberId, { actor, reason });
  return null;
}

/**
 * 后台写入某条经营载体后，顺手判定它背后的会员要不要升级。
 * 只认「新事件」：上架商品、开店/设店主、建易货商户、开拼团活动——
 * 因此商品下架、店铺停用不会触发任何降级（降级只有手动一条路）。
 */
export function syncMerchantFromRecord(store, kind, row, options = {}) {
  if (!row) return [];
  const targets = new Set();
  const addOwnerOfShop = shopId => {
    const shop = shopId && store.get('platformShops', shopId);
    if (shop?.ownerId) targets.add(shop.ownerId);
  };
  if (kind === 'products') {
    addOwnerOfShop(row.shopId);
    const merchant = row.barterMerchantId && store.get('barterMerchants', row.barterMerchantId);
    if (merchant?.memberId) targets.add(merchant.memberId);
  }
  if (kind === 'platformShops' && row.ownerId) targets.add(row.ownerId);
  if (kind === 'platformLotteries') addOwnerOfShop(row.shop_id);
  if (kind === 'barterMerchants' && row.memberId) targets.add(row.memberId);
  if (kind === 'stores' && row.ownerMemberId) targets.add(row.ownerMemberId);
  if (kind === 'offlineProducts') {
    const shop = store.get('stores', row.storeId);
    if (shop?.ownerMemberId) targets.add(shop.ownerMemberId);
  }
  return [...targets].map(memberId => syncMerchantMember(store, memberId, options)).filter(Boolean);
}

/** 一次性回填：给存量会员跑一遍判定，返回升级明细供部署后核对；只传 memberId 时只处理这一位 */
export function resyncMerchantMembers(store, options = {}) {
  const cache = buildCache(store);
  const at = options.at || new Date().toISOString();
  const upgraded = [];
  const scope = store.all('members').filter(row => row.status === 'normal' && row.source !== 'synthetic' && (!options.memberId || row.id === options.memberId));
  for (const member of scope) {
    const row = syncMerchantMember(store, member.id, { at, resync: true, actor: options.actor || 'system', cache });
    if (row) upgraded.push({ id: row.id, name: row.name, memberId: row.memberId, channels: row.merchantChannels });
  }
  return { scanned: scope.length, upgraded };
}

function buildCache(store) {
  const products = store.all('products'), offlineProducts = store.all('offlineProducts');
  return {
    products, offlineProducts,
    productsByShop: groupBy(products, row => row.shopId),
    productsByMerchant: groupBy(products, row => row.barterMerchantId),
    offlineProductsByStore: groupBy(offlineProducts, row => row.storeId),
    activitiesByShop: groupBy(store.all('platformLotteries'), row => row.shop_id),
    shopsByOwner: groupBy(store.all('platformShops'), row => row.ownerId),
    merchantsByMember: groupBy(store.all('barterMerchants'), row => row.memberId),
    storesByOwner: groupBy(store.all('stores'), row => row.ownerMemberId)
  };
}
