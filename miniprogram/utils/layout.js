function headerMetrics() {
  const info = wx.getWindowInfo();
  const capsule = wx.getMenuButtonBoundingClientRect();
  const statusBarHeight = info.statusBarHeight || 24;
  const navigationHeight = capsule && capsule.height > 0
    ? (capsule.top - statusBarHeight) * 2 + capsule.height
    : 44;
  return { statusBarHeight, navigationHeight: Math.max(40, navigationHeight) };
}

function selectTab(page, index) {
  if (typeof page.getTabBar === 'function') {
    const tabBar = page.getTabBar();
    if (tabBar) tabBar.setData({ selected: index });
  }
}

module.exports = { headerMetrics, selectTab };
