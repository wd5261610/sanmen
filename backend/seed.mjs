import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
export function seedData(root) {
  // 展示/种子数据：catalog、services、store-categories 只服务初始化，放在 backend/data，
  // 不进小程序包（否则会被微信「代码质量」判为无依赖文件）；仍随小程序使用的静态数据留在 miniprogram/data。
  function source(file) {
    const name = file.replace(/^\.\//, '').replace(/\.js$/, '');
    for (const base of ['backend/data', 'miniprogram/data']) {
      try { return readFileSync(path.join(root, base, name + '.js'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw new Error('Missing static data file: ' + name);
  }
  function data(file) {
    const module = { exports: {} };
    vm.runInNewContext(source(file), { module, exports: module.exports, require: request => data(request.replace(/^\.\//, '').replace(/\.js$/, '')) });
    return module.exports;
  }
  const catalog = data('catalog');
  const home = data('seed-products');
  const discover = data('discover-products');
  const stores = data('store-categories');
  const services = data('services');
  const products = [...home.seedProducts.map(p => ({ ...p, placement: 'home', category: '食品', categories: ['gifts', 'savings'] })), ...discover.discoverProducts.map(p => ({ ...p, placement: 'discover', categories: ['benefits'] }))].map((p, i) => ({ ...p, brand: '渔洲易选', stock: 100, purchasePrice: 0, settlementPrice: 0, pv: 0, points: 0, weight: 1, sn: 'HBX-' + (i + 1), selfPickup: 'no', freightId: 'default', status: 'normal', weigh: 100 - i, skus: [], imageHeight: p.imageHeight || 348, memberPrice: p.memberPrice === '' ? '' : Number(p.memberPrice || 99).toFixed(2), retailPrice: p.retailPrice === '' ? '' : Number(p.retailPrice || 129).toFixed(2), deduction: p.deduction || '', content: p.description }));
  const categories = [...catalog.categories.map(p => ({ ...p, scope: 'catalog' })), ...discover.discoverCategories.filter(n => n !== '推荐').map((name, i) => ({ id: 'discover-' + i, name, scope: 'discover' })), ...stores.storeCategories.map(p => ({ ...p, scope: 'store' }))].map((p, i) => ({ ...p, status: 'normal', parentId: '', weigh: 100 - i }));
  return {
    products, categories,
    brands: [{ id: 'haibaxian', name: '渔洲易选', category: '食品', image: '/assets/store-logo.png', status: 'normal' }],
    pages: [{ id: 'home-banner', name: '绿色海鲜', position: 'home', image: '/assets/seafood-banner.png', categoryId: 'bestsellers', status: 'normal', weigh: 100 }],
    members: [{ id: 'demo-member', name: '本地演示会员', memberId: 'LOCAL-00000001', level: '普通会员', electronic: 0, consumption: 0, points: 0, status: 'normal' }],
    services: [...services.featuredServices.map(p => ({ ...p, group: 'featured' })), ...services.lifeServices.map(p => ({ ...p, group: 'life' }))].map((p, i) => ({ ...p, status: 'normal', appId: '', path: '', weigh: 100 - i, description: '外部服务 AppID 和路径待配置' })),
    announcements: [{ id: 'home-news', name: '渔洲易选商城上线公告', scope: 'home', content: '欢迎来到渔洲易选商城。本地后台已与前端连接，可在后台修改商品、分类、门店和服务配置。本环境用于本机联调，订单支付尚未接入在线支付。', status: 'normal' }, { id: 'discover-news', name: '商城更新公告', scope: 'discover', content: '好物优选商品支持后台维护，价格与库存以本地数据库的配置为准。', status: 'normal' }],
    freight: [{ id: 'default', name: '默认包邮模板', valuation: 'piece', firstUnits: 1, firstFee: 0, extraUnits: 1, extraFee: 0, freeAbove: 0, status: 'normal' }],
    activities: [],
    stores: [], groups: [], groupProducts: [], coupons: [], reviews: [], videos: [], withdrawals: []
  };
}
