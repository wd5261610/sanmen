const api = require('./utils/api');
const invitations = require('./utils/invitation-pending');
App({
  onLaunch(options) { invitations.capture(options, api.baseUrl); },
  onShow(options) { invitations.capture(options, api.baseUrl); },
  globalData: { brandName: '渔洲易选商城', demo: false, apiBaseUrl: 'https://api.haohuomall.cn' }
});
