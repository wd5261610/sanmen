const routes = require('./design-routes');
let opening = false;
const home = '/pages/home/index', account = '/pages/account/index';
function safeTarget(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\\#\u0000-\u0020]/.test(value)
    || !/^\/pages\/[a-z-]+\/index(?:\?.*)?$/.test(value)
    || value.split('?')[0] === '/pages/login/index' || !routes.allowed(value)) return account;
  return value;
}
function currentTarget() {
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
  const page = pages[pages.length - 1];
  if (!page) return account;
  const path = '/' + String(page.route || '').replace(/^\//, '');
  const query = Object.entries(page.options || {}).filter(([key, value]) =>
    /^[a-zA-Z0-9_]{1,40}$/.test(key) && !/^(returnTo|token|secret|password|invite|scene)$/i.test(key)
      && typeof value === 'string' && value.length <= 512)
    .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value)).join('&');
  return safeTarget(path + (query ? '?' + query : ''));
}
function open() {
  const target = currentTarget();
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
  if (opening || pages[pages.length - 1]?.route === 'pages/login/index') return false;
  opening = true;
  wx.navigateTo({ url: '/pages/login/index?returnTo=' + encodeURIComponent(target), fail: () => { opening = false; } });
  return true;
}
function entered() { opening = false; }
function finish(value) {
  opening = false;
  const target = safeTarget(value), base = target.split('?')[0];
  // 只有不带参数的底栏页才用 switchTab（switchTab 会丢弃参数）；带参数的详情目标一律 reLaunch 保留参数。
  if (target.indexOf('?') < 0 && [home, '/pages/discover/index', '/pages/offline/index', '/pages/barter/index', account].includes(base)) wx.switchTab({ url: base });
  else wx.reLaunch({ url: target, fail: () => wx.switchTab({ url: account }) });
}
function cancel() { opening = false; wx.switchTab({ url: home }); }
module.exports = { safeTarget, currentTarget, open, entered, finish, cancel };
