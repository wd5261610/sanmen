const api = require('../../utils/api');
const design = require('../../utils/design');

// 公告由后台「商城配置 → 公告」发布，scope 决定投放位置：
// home = 首页「今日公告」，discover = 好物优选「商城头条」。
const scopes = {
  home: { title: '今日公告', empty: '商城暂无公告，稍后再来看看' },
  discover: { title: '商城头条', empty: '商城暂无头条，稍后再来看看' }
};

function scopeOf(options) {
  return options && options.scope === 'discover' ? 'discover' : 'home';
}

// 后台只维护标题与正文，发布时间直接取实体的更新时间，避免多一个要手动填的字段。
function day(value) {
  const date = new Date(value || '');
  if (Number.isNaN(date.getTime())) return '';
  const pad = number => (number < 10 ? '0' + number : String(number));
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

Page({
  data: {
    statusBarHeight: 24, navigationHeight: 44,
    title: scopes.home.title, scope: 'home', empty: scopes.home.empty,
    notices: [], loading: true, error: ''
  },

  onLoad(options) {
    const scope = scopeOf(options);
    design.init(this, scopes[scope].title);
    this.setData({ scope, empty: scopes[scope].empty });
    return this.loadNotices();
  },

  loadNotices() {
    this.setData({ loading: true, error: '' });
    // 公告是公开内容，无需登录态，断网时给重试入口而不是空白页。
    return api.request('shop/announcements', 'GET', undefined, false).then(rows => {
      const notices = (Array.isArray(rows) ? rows : [])
        .filter(row => row && row.scope === this.data.scope)
        .map(row => ({
          id: row.id,
          title: row.name || '公告',
          content: row.content || '',
          publishedAt: day(row.updatedAt || row.createdAt)
        }));
      this.setData({ notices, loading: false });
    }).catch(error => this.setData({
      loading: false,
      error: (error && error.message) || '公告加载失败，请重试'
    }));
  },

  onRetry() { return this.loadNotices(); },
  onBack() { design.back(); },
  onShareAppMessage() { return { title: '渔洲易选商城 · ' + this.data.title, path: '/pages/home/index' }; }
});
