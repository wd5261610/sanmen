// Merchant categories shown in the supplied reference. No merchant records yet.
const storeCategories = [
  { id: 'restaurant', name: '餐饮美食', image: '/assets/store-category-restaurant.png' },
  { id: 'retail', name: '百货商超', image: '/assets/store-category-retail.png' },
  { id: 'office', name: '办公文具', image: '/assets/store-category-office.png' },
  { id: 'automotive', name: '车修售配', image: '/assets/store-category-automotive.png' },
  { id: 'property', name: '房产中介', image: '/assets/store-category-property.png' },
  { id: 'fashion', name: '服装箱包', image: '/assets/store-category-fashion.png' },
  { id: 'advertising', name: '广告策划', image: '/assets/store-category-advertising.png' },
  { id: 'furniture', name: '家居家纺', image: '/assets/store-category-furniture.png' },
  { id: 'laundry', name: '家政干洗', image: '/assets/store-category-laundry.png' },
  { id: 'wellness', name: '健康养生', image: '/assets/store-category-wellness.png' }
];
const storeTabs = [{ id: 'followed', name: '关注' }, { id: 'recommended', name: '推荐' }].concat(storeCategories);
module.exports = { storeCategories, storeTabs };
