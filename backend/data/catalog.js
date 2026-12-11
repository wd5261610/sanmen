// 示例商品只用于交互验收。商品、库存、价格及门店资料由后续接口提供。
const categories = [
  { id: 'savings', name: '自营专区', image: '/assets/savings-card.png' },
  { id: 'gifts', name: '特惠套餐', image: '/assets/gift-card.png' },
  { id: 'bestsellers', name: '门店热卖', image: '/assets/bestsellers-card.png' },
  { id: 'benefits', name: '好物优选', image: '/assets/benefits-card.png' },
  { id: 'group', name: '团购专区', image: '/assets/group-card.png' },
  { id: 'frozen', name: '易货交易', image: '/assets/frozen-card.png' }
];
const { seedProducts } = require('./seed-products');
const products = ['gift-2000', 'gift-5000', 'gift-10000'].map(id => ({ ...seedProducts.find(p => p.id === id), categories: ['savings'] }));

function findProducts(keyword, category) {
  const query = String(keyword || '').trim().toLowerCase();
  return products.filter(product =>
    (!category || product.categories.indexOf(category) !== -1) &&
    (!query || (product.name + product.description).toLowerCase().indexOf(query) !== -1)
  );
}
module.exports = { categories, products, findProducts };
