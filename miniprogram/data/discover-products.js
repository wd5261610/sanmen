// Display data transcribed from the supplied 好物优选 screenshots.
// The final product's price is not visible in the source, so it is left unset.
const discoverCategories = ['推荐', '女装', '食品', '手机数码', '男装', '鞋靴', '百货', '美妆'];
const discoverProducts = [
  { id: 'discover-gift-988', name: '988型即食礼包', image: '/assets/discover-gift-988.png', imageHeight: 348, category: '食品', retailPrice: '468.00', memberPrice: '388.00', deduction: '194', description: '海八鲜988型即食礼包，开袋即食' },
  { id: 'discover-honey', name: '大佬徐蜜语花香礼盒', subtitle: '(椴树蜜)', image: '/assets/discover-honey.png', imageHeight: 440, category: '食品', retailPrice: '260.00', memberPrice: '230.00', deduction: '115', description: '花香礼盒 · 椴树蜜' },
  { id: 'discover-therapy', name: '藏秘头疗券', image: '/assets/discover-therapy.png', imageHeight: 460, category: '百货', retailPrice: '350.00', memberPrice: '700.00', deduction: '350', description: '头疗服务券，到店核销使用' },
  { id: 'discover-nutrition', name: '红景天复合营养品', image: '/assets/discover-nutrition.png', imageHeight: 515, category: '食品', retailPrice: '', memberPrice: '', deduction: '', description: '红景天复合营养品，规格与价格以商品页为准。' }
];

function discoverColumns(category = '推荐') {
  const products = category === '推荐' ? discoverProducts : discoverProducts.filter(item => item.category === category);
  return [products.filter((_, index) => index % 2 === 0), products.filter((_, index) => index % 2 === 1)];
}

module.exports = { discoverCategories, discoverProducts, discoverColumns };
