/**
 * 好物优选首屏的「主题横幅 + 爆款双位」。
 *
 * 两件事：
 *   1. 横幅（原深海捕捞那张静态图）改成可配置，图片或视频二选一；
 *   2. 横幅上方那两个装饰面板（原 discover-featured.png / discover-popular.png 两张贴图）
 *      改成真实商品位，左右各一个，后台可指定。
 *
 * 兜底规则（用户 2026-12-09 定）：**超过 7 天没人手动设置**，就用「近 30 天销量最好和第二」的商品顶上。
 * 「手动设置过」= 后台保存时 slotA/slotB 真的变了（server.mjs 里比对后写 slotsUpdatedAt），
 * 只改横幅类型不算 —— 否则改一次横幅就把自动榜单续期了，爆款位会一直停在旧商品上。
 *
 * 为什么不复用 pages 实体（店铺装修）：那里是「一张图 + 跳转」的横幅模型，
 * 表达不了「两个商品位 + 过期自动兜底」，硬塞进去后台表单也填不出来。
 */
import { fail } from './domain.mjs';
import { isDiscoverProduct } from './consumption-rules.mjs';

export const decorSettingKey = 'discoverDecor';
/**
 * 首屏装修的作用域。好物优选与易货专区**共用同一套**「横幅（图/视频）+ 双爆款位 + 7 天兜底」逻辑，
 * 只是商品池、设置 key、后台文案不同。新增第三个专区时在这里加一行即可，不要复制整个模块。
 */
export const decorScopes = Object.freeze({
  discover: { key: 'discoverDecor', area: 'discover', label: '好物优选' },
  barter: { key: 'barterDecor', area: 'barter', label: '易货专区' }
});
export const decorSettingKeys = Object.freeze(Object.values(decorScopes).map(scope => scope.key));
/** 由 settings key 反查作用域，供保存路由判断该比对哪一份商品位 */
export const scopeOfDecorKey = key => Object.keys(decorScopes).find(name => decorScopes[name].key === key) || 'discover';
/** 手动设置的有效期：超过这么多天没有重新设置，就换成自动销量榜 */
export const manualFreshDays = 7;
/** 自动榜单的统计窗口（天） */
export const salesWindowDays = 30;

/** 已付款且未取消／未退款的状态。unpaid/cancelled/refunded 都不算销量。 */
const paidStates = new Set(['shipping', 'receiving', 'commenting', 'completed']);
/** 测试单、联调单、非卖品不进爆款位：它们通常价格失真、也没有真实买家 */
const testProductPattern = /(测试|勿拍|非卖品|联调|试拍)/;
const dayMs = 24 * 60 * 60 * 1000;
const text = value => String(value ?? '').trim();

export const defaultDecor = Object.freeze({
  bannerType: 'image',
  // 默认沿用原来那张龙虾图，没配置过的时候外观不变
  bannerImage: '/assets/discover-lobster-banner.png',
  bannerVideo: '',
  bannerPoster: '',
  slotA: '',
  slotB: '',
  slotsUpdatedAt: ''
});

/** 读配置并把缺省值补齐；历史数据缺字段也不会让页面空掉 */
export function readDecor(store, scope = 'discover') {
  const key = (decorScopes[scope] || decorScopes.discover).key;
  const raw = store.setting(key) || {};
  return {
    bannerType: raw.bannerType === 'video' && text(raw.bannerVideo) ? 'video' : 'image',
    bannerImage: text(raw.bannerImage) || defaultDecor.bannerImage,
    bannerVideo: text(raw.bannerVideo),
    bannerPoster: text(raw.bannerPoster),
    slotA: text(raw.slotA),
    slotB: text(raw.slotB),
    slotsUpdatedAt: text(raw.slotsUpdatedAt)
  };
}

/** 手动设置是否还在有效期内 */
export function manualIsFresh(decor, now = Date.now()) {
  const at = Date.parse(decor.slotsUpdatedAt || '');
  if (!Number.isFinite(at)) return false;
  return now - at < manualFreshDays * dayMs;
}

/** 手动设置的剩余有效天数（已过期返回 0） */
export function manualDaysLeft(decor, now = Date.now()) {
  const at = Date.parse(decor.slotsUpdatedAt || '');
  if (!Number.isFinite(at)) return 0;
  const left = manualFreshDays * dayMs - (now - at);
  return left > 0 ? Math.ceil(left / dayMs) : 0;
}

/**
 * 近 N 天各商品的已付件数。
 * 口径：paymentAt（没有就退回 createdAt）落在窗口内，且订单未取消未退款。
 * 用件数而不是订单数：一次买 5 件的商品比一次买 1 件的更该算爆款。
 */
export function salesCounts(store, { days = salesWindowDays, now = Date.now() } = {}) {
  const since = now - days * dayMs;
  const counts = new Map();
  for (const order of store.orders()) {
    if (!paidStates.has(order.state)) continue;
    const at = Date.parse(order.paymentAt || order.createdAt || '');
    if (!Number.isFinite(at) || at < since) continue;
    for (const item of order.items || []) {
      const id = text(item.productId);
      if (!id) continue;
      const quantity = Number(item.quantity) > 0 ? Number(item.quantity) : 1;
      counts.set(id, (counts.get(id) || 0) + quantity);
    }
  }
  return counts;
}

/** 能上爆款位的商品：属于本专区、在售、有图、还有货、不是测试品 */
const promotable = (product, scope = 'discover') => Boolean(product)
  && (scope === 'barter' ? product.placement === 'barter' : isDiscoverProduct(product))
  && (!product.status || product.status === 'normal')
  && Boolean(text(product.image))
  && Number(product.stock) !== 0
  && !testProductPattern.test(text(product.name));

/**
 * 近 N 天销量榜（只含可上位的商品）。
 * 同销量按排序权重、再按名称排，保证每次刷新顺序稳定。
 */
export function topSellers(store, { pool, limit = 2, days = salesWindowDays, now = Date.now(), scope = 'discover' } = {}) {
  const counts = salesCounts(store, { days, now });
  const rows = (pool || [])
    .filter(product => promotable(product, scope))
    .map(product => ({ product, quantity: counts.get(product.id) || 0 }))
    .filter(row => row.quantity > 0)
    .sort((a, b) => b.quantity - a.quantity
      || (Number(b.product.weigh) || 0) - (Number(a.product.weigh) || 0)
      || text(a.product.name).localeCompare(text(b.product.name), 'zh-CN'));
  return rows.slice(0, Math.max(1, limit));
}

/** 横幅：视频优先（配了视频且类型是 video），否则图片 */
export function resolveBanner(decor) {
  if (decor.bannerType === 'video' && decor.bannerVideo) {
    return {
      type: 'video',
      src: decor.bannerVideo,
      poster: decor.bannerPoster || decor.bannerImage || defaultDecor.bannerImage
    };
  }
  return { type: 'image', src: decor.bannerImage || defaultDecor.bannerImage, poster: '' };
}

/**
 * 首屏装饰的最终形态。
 * @param scope discover（好物优选）或 barter（易货专区）
 * @param pool 已按公开口径过滤过的本专区商品（由调用方传入，避免这里再读一遍库）
 * @param mapProduct 把商品记录转成小程序列表行（复用商品的公开报价口径）
 */
export function resolveDecor(store, { scope = 'discover', pool = [], mapProduct = row => row, now = Date.now() } = {}) {
  const decor = readDecor(store, scope);
  const fresh = manualIsFresh(decor, now);
  const byId = new Map((pool || []).map(product => [product.id, product]));
  // 位次要保住：chosen[0] 恒为左位、chosen[1] 恒为右位。
  // 早期实现是「手动位先 push、自动位追加」，于是只设右位（slotB）时商品会被顶到第 0 位，
  // 前台按 index 渲染就显示成左侧「每日推荐」——后台明明写的是「右侧·人气爆款」。
  // 现在先按位落座，空位再由销量榜补，位次不变。
  const chosen = [null, null];
  const taken = new Set();

  if (fresh) {
    [decor.slotA, decor.slotB].forEach((id, index) => {
      const product = id ? byId.get(id) : null;
      // 手动指定的商品被下架、卖空或换出本专区后，这个位置退回自动榜，不显示坏卡片
      if (!product || !promotable(product, scope) || taken.has(product.id)) return;
      taken.add(product.id);
      chosen[index] = { product, mode: 'manual' };
    });
  }

  if (chosen.some(row => !row)) {
    for (const row of topSellers(store, { pool, limit: 2 + taken.size, now, scope })) {
      const empty = chosen.indexOf(null);
      if (empty < 0) break;
      if (taken.has(row.product.id)) continue;
      taken.add(row.product.id);
      chosen[empty] = { product: row.product, mode: 'auto' };
    }
  }

  // slot 用**原始位次**，不能按压缩后的下标重新编号：
  // 只设右位又没有销量榜可补时（新站、刚开专区），右位商品会变成唯一的第 0 项，
  // 前台按 index 渲染就跑到左侧「每日推荐」去。空位就是不出现，但位次不能串。
  const items = [];
  chosen.forEach((row, index) => {
    if (!row) return;
    items.push({ ...mapProduct(row.product), slotMode: row.mode, slot: index === 0 ? 'A' : 'B' });
  });
  const manualHit = chosen.some(row => row && row.mode === 'manual');
  return {
    banner: resolveBanner(decor),
    promo: {
      source: manualHit ? 'manual' : 'auto',
      slotsUpdatedAt: decor.slotsUpdatedAt,
      daysLeft: manualDaysLeft(decor, now),
      windowDays: salesWindowDays,
      items
    }
  };
}

/** 保存前的路径校验：视频只认 /uploads 或 /assets 下的 mp4，图片走 safeImage 那套（schema 已校验） */
export function validateDecorAssets(value) {
  const video = text(value.bannerVideo);
  if (video && !/^\/(uploads|assets)\/[a-zA-Z0-9_.\/-]+\.mp4$/.test(video)) fail('视频请使用上传得到的 .mp4 路径');
  const poster = text(value.bannerPoster);
  if (poster && !/^\/(uploads|assets)\/[a-zA-Z0-9_.\/-]+$/.test(poster)) fail('视频封面请使用图片空间里的路径');
  return value;
}
