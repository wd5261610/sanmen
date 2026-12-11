const routes = require('./design-routes');
// tab: true 表示该页在 app.json 的 tabBar.list 里，必须用 switchTab 打开；
// 线下门店、易货交易是普通页面，只能 navigateTo（用 switchTab 会静默失败，点了没反应）。
const items = [
  { text: '首页', path: '/pages/home/index', tab: true, icon: '/assets/icon-home-outline.png', selectedIcon: '/assets/icon-home.png' },
  { text: '好物优选', path: '/pages/discover/index', tab: true, icon: '/assets/icon-discover.png', selectedIcon: '/assets/icon-discover-active.png' },
  { text: '线下门店', path: '/pages/offline/index', tab: true, icon: '/assets/tab-store-yuzhou.png', selectedIcon: '/assets/tab-store-yuzhou-active.png' },
  { text: '易货交易', path: '/pages/barter/index', tab: true, icon: '/assets/icon-services.png', selectedIcon: '/assets/icon-services-active.png' },
  { text: '我的', path: '/pages/account/index', tab: true, icon: '/assets/icon-account.png', selectedIcon: '/assets/icon-account-active.png' }
];
function switchTab(event) {
  const index = Number(event.currentTarget.dataset.index), item = items[index];
  if (!item || index === this.data.selected) return;
  routes.open(item.path, item.tab === true);
}
module.exports = { items, switchTab };
