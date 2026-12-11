/**
 * 履约方式（自提 / 配送）的资格判定 —— 单一入口。
 *
 * 2026-12-02 定的口径：
 *   - **货在平台总仓或商家门店**（自营专区、特惠套餐、易货专区、好物优选的本地现货）→ 会员可二选一：快递配送 / 到店自提；
 *   - **对接供应链代发的商品** → 只能配送，货在对方仓，平台与门店都没有实物，
 *     放成自提单只会让客户拿着核销码跑空一趟。
 *
 * 「哪些商品只能配送」有两个来源，任一命中即禁自提：
 *   1. `supplierProducts` 存在该商品映射 —— 付款后要自动向对方下单，货在对方仓；
 *      **不要用硬编码商品名单代替它**，名单会随上新漂移，漏一个就把供应链货放成自提单。
 *   2. 商品显式勾了「仅支持配送」（`pickupDisabled='no'`）—— 给运营留的手动开关：
 *      截图选品但未接通 API 的代发商品、大件、易碎件，都可以用它兜住，
 *      不必为了禁自提去伪造一条供应商映射（那会误触发供应链下单链路）。
 */

/** 该商品是否由供应链代发（存在供应商 SKU 映射即视为代发）。 */
export const isSupplyChainProduct = (store, productId) => Boolean(store && productId && store.get('supplierProducts', String(productId)));

/** 供应链代发商品编号集合；批量判定（列表、报表）用。 */
export const supplyChainProductIds = store => new Set((store ? store.all('supplierProducts') : []).map(row => row.productId));

/** 该商品是否被禁止自提：供应链代发，或运营显式勾了「仅支持配送」。 */
export const pickupForbidden = (store, productId) => {
  if (!store || !productId) return false;
  if (isSupplyChainProduct(store, productId)) return true;
  return store.get('products', String(productId))?.pickupDisabled === 'no';
};

/**
 * 是否允许自提。
 *
 * `blocked` 是订单行上的快照字段 `noPickup`：核销台与订单视图拿不到 store 的商品表，
 * 只能读行快照，否则「商品后来补了供应商映射」会把历史自提单判成不合格。
 * 缺省（undefined）按允许处理 —— 2026-12-07 之前的历史订单行根本没写这个字段。
 *
 * **不看专区**：2026-12-02 的写法是「只有好物优选看快照，其他专区一律放行」，
 * 但易货专区当时就有 6 件供应链代发商品（`barter-cc-*`），报价页因此显示可自提，
 * 提交时才被 `domain.mjs` 的建单闸门挡下 409。履约方式只跟货在哪里有关，与专区无关。
 */
export const pickupAllowedFor = blocked => !blocked;
