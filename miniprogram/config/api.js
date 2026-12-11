// 模拟器连接统一本地服务；真机地址由 start-device-debug.ps1 配置。
// useRemote=true 时全部请求走线上服务器（体验版/真机实测在线支付必须为 true）。
// 注意：deviceBaseUrl 必须保持字符串字面量，start-device-debug.ps1 会按字面量替换它。
const useRemote = true;
module.exports = {
  useRemote,
  remoteBaseUrl: 'https://api.haohuomall.cn',
  baseUrl: 'https://api.haohuomall.cn',
  // 商品图片和远程静态资源走 CDN；API 请求仍直连 baseUrl。
  cdnBaseUrl: 'https://cdn.haohuomall.cn',
  deviceBaseUrl: '',
  // localDemo 是「本地演示登录」的能力开关，与接口地址无关：
  // 线上服务端为 wechat 模式时不会走到该分支，本地联调则需要它。
  localDemo: false,
  // 大图由同一商城服务提供原文件；图标和页面布局仍随小程序打包。
  remoteAssets: [
    '/assets/discover-lobster-banner.png', '/assets/discover-fish-banner.png',
    '/assets/detail-yellowfish.png', '/assets/detail-soy-visible.png',
    '/assets/store-logo.png',
    '/assets/discover-gift-988.png', '/assets/discover-honey.png', '/assets/discover-therapy.png', '/assets/discover-nutrition.png',
    '/assets/seafood-banner.png', '/assets/detail-hero-photo.png', '/assets/group-toothbrush.png'
  ]
};
