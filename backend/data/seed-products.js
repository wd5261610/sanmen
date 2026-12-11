// 初始化种子商品：仅用于本地测试库与新装环境的初始数据，不进小程序包。
// 2026-11-21：首页商品改由后台配置驱动，原始的「海八鲜」演示商品与其随包图片一并移除。
// 这里保留同样的 id 形态，供支付、订单、门店等流程的自动化测试复用。
const seedProducts = [
  { id: 'gift-2000', name: '演示礼盒2000型', retailPrice: '2280.00', memberPrice: '2000.00', deduction: '1000', description: '海鲜礼盒 · 企业优选', image: '/assets/store-logo.png', imageHeight: 348 },
  { id: 'gift-10000', name: '演示礼盒10000型', retailPrice: '12000.00', memberPrice: '10000.00', deduction: '5000', description: '海鲜礼盒 · 企业优选', image: '/assets/store-logo.png', imageHeight: 348 },
  { id: 'gift-5000', name: '演示礼盒5000型', retailPrice: '6000.00', memberPrice: '5000.00', deduction: '2500', description: '海鲜礼盒 · 企业优选', image: '/assets/store-logo.png', imageHeight: 348 },
  { id: 'gift-partner', name: '演示企业优选套餐', retailPrice: '16000.00', memberPrice: '13800.00', deduction: '', description: '企业采购套餐 · 全额现金', image: '/assets/store-logo.png', imageHeight: 348 }
];
module.exports = { seedProducts };
