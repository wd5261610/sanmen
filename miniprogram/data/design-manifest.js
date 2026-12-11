// Only screens and product placements with a saved, reviewed Figma design.
const screens = {
  home: '7:68', discover: '17:4019', account: '29:8290', catalog: '22:5391', product: '25:6183',
  orders: '57:11142', wallet: '40:10379', addresses: '81:19343', 'member-center': '32:9458',
  requests: '86:20564', merchant: '72:15834', bank: '78:19055', contract: '94:11724', avatar: '32:9287', login: '40:10289', 'group-join': '104:14847', checkout: '118:13466', cashier: '118:13468'
};
// Explicitly authorized native additions; no invented Figma node IDs.
const nativeScreens = { offline: '2026-10-15用户确认门店页面稿并授权接入', 'offline-detail': '2026-11-21门店列表改为底栏 tab 页后，门店主页/商品/下单/核销等视图拆到本页承载，版式沿用原门店页无设计稿节点', barter: '2026-10-30易货专区原生实现，无设计稿节点', 'barter-detail': '2026-10-31易货商品详情页，复用易货专区视觉，无设计稿节点', agreement: '2026-11-01用户协议与隐私政策页，纯文本协议渲染无设计稿节点，提审合规必查且登录页已引用', announcement: '2026-11-02用户要求首页今日公告与好物优选商城头条接通后台公告，原生列表页无设计稿节点', 'package-entitlements': '2026-11-26特惠套餐含 4 张旅游券需分点多处核销，会员端权益包页为原生实现，无设计稿节点', 'venue-redeem': '2026-11-26合作方（酒店/餐厅/渔船）扫码核销页，仅场所账号可用，原生实现无设计稿节点', express: '2026-11-27订单物流轨迹页，随快递取号接入新增，原生实现无设计稿节点' };
const homeIds = ['gift-2000', 'gift-10000', 'gift-5000', 'gift-partner'];
const savingsIds = ['gift-2000', 'gift-5000', 'gift-10000'];
const specialIds = ['gift-partner'];
// User selected two supplier products on 2026-10-11; reuse the existing detail layout.
const supplierDiscoverIds = ['discover-jxhh-23359647', 'discover-jxhh-1793'];
const discoverIds = ['discover-gift-988', 'discover-honey', 'discover-therapy', 'discover-nutrition'].concat(supplierDiscoverIds);
const detailIds = homeIds.concat(discoverIds);
// Special packages now use the same checkout for delivery or whole-order pickup.
const accountCheckoutIds = savingsIds.concat(discoverIds, specialIds);
const discoverDetails = { 'discover-gift-988': '131:18485', 'discover-honey': '131:18939', 'discover-therapy': '131:19409', 'discover-nutrition': '131:19879' };
const groupIds = ['group-toothbrush'];
const categoryIds = ['savings', 'gifts', 'bestsellers', 'benefits', 'group', 'frozen'];
// The user explicitly requested this new statistics view on 2026-10-11.
// Its Figma synchronization is pending; do not invent a design node mapping.
const memberViews = ['settings', 'profile', 'security', 'notifications', 'general', 'about', 'friends', 'support', 'performance', 'metric'];
const overlays = { activityNotice: '62:12405', sharePanel: '67:13393', sharePoster: '67:13424', consumptionSku: '118:13187' };
const legacyProductIds = ['crab', 'hairy-crab', 'lobster', 'fish', 'shrimp', 'shellfish', 'abalone', 'gift', 'frozen'];
function selectProducts(rows, ids) { return ids.map(id => rows.find(row => row.id === id)).filter(Boolean); }
// Authorized on 2026-10-24: reuse the reviewed consumption layouts for admin products.
const dynamicConsumptionId = (id, area) => area === 'savings' && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const dynamicSpecialId = (id, area) => dynamicConsumptionId(id, area === 'gifts' ? 'savings' : '');
// 后台新增的好物优选商品复用已评审的好物优选详情页与收银台，不需要设计稿节点。
const dynamicDiscoverId = (id, area) => area === 'benefits' && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const dynamicProductId = (id, area) => dynamicConsumptionId(id, area) || dynamicSpecialId(id, area) || dynamicDiscoverId(id, area);
const isSpecialProduct = row => row.purchaseArea === 'gifts' || specialIds.includes(row.id);
const selectSpecialProducts = rows => rows.filter(isSpecialProduct);
const isSavingsProduct = row => row.purchaseArea === 'savings' || savingsIds.includes(row.id);
function selectSavingsProducts(rows) { return selectProducts(rows.filter(isSavingsProduct), savingsIds).concat(rows.filter(row => isSavingsProduct(row) && !savingsIds.includes(row.id))); }
// 好物优选与自营专区同一口径：固定编号只是历史排序，后台把商品放进该专区就自动进列表。
const isDiscoverProduct = row => row.purchaseArea === 'benefits' || discoverIds.includes(row.id);
function selectDiscoverProducts(rows) { return selectProducts(rows.filter(isDiscoverProduct), discoverIds).concat(rows.filter(row => isDiscoverProduct(row) && !discoverIds.includes(row.id))); }
module.exports = { screens, nativeScreens, overlays, homeIds, savingsIds, specialIds, detailIds, discoverIds, supplierDiscoverIds, discoverDetails, accountCheckoutIds, groupIds, categoryIds, memberViews, legacyProductIds, selectProducts, dynamicSpecialId, dynamicDiscoverId, dynamicProductId, isSpecialProduct, selectSpecialProducts, dynamicConsumptionId, isSavingsProduct, selectSavingsProducts, isDiscoverProduct, selectDiscoverProducts };
