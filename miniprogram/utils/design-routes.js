const manifest = require('../data/design-manifest');
// 与 app.json 的 tabBar.list 严格一致：只有这五页能用 switchTab 打开，其余页面必须 navigateTo。
// tab 页不能带参数跳转，也不能被 navigateTo 打开；门店详情等视图已独立到 pages/offline-detail。
const tabPages = ['/pages/home/index', '/pages/discover/index', '/pages/offline/index', '/pages/barter/index', '/pages/account/index'];
function unavailable() { wx.showToast({ title: '该页面尚未设计，暂未开放', icon: 'none' }); }
function allowed(url) {
  const path = String(url || '').split('?')[0];
  const match = /^\/pages\/([^/]+)\/index$/.exec(path);
  if (!match || !(manifest.screens[match[1]] || manifest.nativeScreens[match[1]])) return false;
  const params = {};
  try { (String(url).split('?')[1] || '').split('&').forEach(pair => { const parts = pair.split('='); params[parts[0]] = decodeURIComponent(parts[1] || ''); }); } catch (_) { return false; }
  if (match[1] === 'offline' || match[1] === 'offline-detail') {
    const view = params.view || 'list';
    if (!['list', 'store', 'product', 'checkout', 'order', 'orders', 'staff', 'pickup', 'merchant'].includes(view)) return false;
    if (['store', 'product', 'checkout'].includes(view) && !/^[a-zA-Z0-9_-]{1,100}$/.test(params.id || '')) return false;
    if (view === 'order' && !/^OFF-[a-f0-9]{32}$/.test(params.id || '')) return false;
    if (view === 'pickup' && !/^HBX[a-zA-Z0-9]+$/.test(params.id || '')) return false;
    return !params.quantity || /^\d{1,3}$/.test(params.quantity) && Number(params.quantity) >= 1 && Number(params.quantity) <= 999;
  }
  if (match[1] === 'catalog') return !params.category || ['savings', 'gifts'].includes(params.category);
  if (match[1] === 'product') return manifest.detailIds.includes(params.id) || manifest.dynamicProductId(params.id, params.area);
  if (match[1] === 'checkout') return manifest.accountCheckoutIds.includes(params.id) || manifest.dynamicProductId(params.id, params.area);
  if (match[1] === 'cashier') return /^HBX[a-zA-Z0-9]+$/.test(params.id || '');
  if (match[1] === 'member-center') return !params.view || manifest.memberViews.includes(params.view);
  if (match[1] === 'requests') return !params.type || params.type === 'feedback';
  return true;
}
function open(url, tab) {
  if (!allowed(url)) { unavailable(); return false; }
  let value = String(url || '');
  let page = value.split('?')[0];
  // 门店详情视图（store/product/checkout/order/pickup/staff/merchant）一律走详情页，
  // 列表页已是 tab 页，带参数进去只会被丢弃，这里兜住任何遗漏的旧入口。
  if (page === '/pages/offline/index' && /[?&]view=(?!list\b)/.test(value)) {
    page = '/pages/offline-detail/index';
    value = page + value.slice(('/pages/offline/index').length);
  }
  // tab 页只能 switchTab 打开，且不能带参数。
  if (tabPages.includes(page)) { wx.switchTab({ url: page }); return true; }
  wx.navigateTo({ url: value });
  return true;
}
function product(id, area) { return open('/pages/product/index?id=' + encodeURIComponent(id) + (['savings', 'gifts', 'benefits'].includes(area) ? '&area=' + area : '')); }
module.exports = { allowed, open, product, unavailable };
