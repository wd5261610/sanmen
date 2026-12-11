// 首页商品完全由后台配置决定：自营专区（savings）排在套餐（gifts）之前。
// 2026-11-21 起移除原先固定的海八鲜四款礼盒与随包图片，改为后台商品数据驱动。
const homeProducts = [];
function orderHomeProducts(products) {
  const ids = homeProducts.map(product => product.id);
  const pinned = ids.map(id => products.find(product => product.id === id)).filter(Boolean);
  const consumption = products.filter(product => product.purchaseArea === 'savings' && !ids.includes(product.id));
  const packages = products.filter(product => product.purchaseArea === 'gifts' && !ids.includes(product.id));
  return pinned.concat(consumption, packages);
}
module.exports = { homeProducts, orderHomeProducts };
