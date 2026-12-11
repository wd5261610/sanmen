const { headerMetrics } = require('../../utils/layout');

// 协议正文维护在 data/agreements.js，页面只负责渲染与滚动定位。
const agreements = require('../../data/agreements');

Page({
  data: { statusBarHeight: 24, navigationHeight: 44, title: '用户协议', sections: [], updatedAt: '' },
  onLoad(options) {
    const type = options.type === 'privacy' ? 'privacy' : 'terms';
    const doc = agreements[type];
    const metrics = headerMetrics();
    this.setData({
      ...metrics,
      title: doc.title,
      sections: doc.sections,
      updatedAt: doc.updatedAt
    });
    wx.setNavigationBarTitle({ title: doc.title });
  },
  onBack() { wx.navigateBack({ delta: 1 }); },
  onShareAppMessage() { return { title: '渔洲易选商城 · ' + this.data.title, path: '/pages/home/index' }; }
});
