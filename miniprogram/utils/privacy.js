// 微信把相册、摄像头、位置等列为隐私接口：调用前必须取得用户对隐私保护指引的同意。
// 未配置隐私指引或旧版客户端没有该接口时按"无需授权"处理，不阻断正常业务。
function grant(platform, message) {
  return new Promise((resolve, reject) => {
    const wx = platform || (typeof globalThis.wx === 'undefined' ? {} : globalThis.wx);
    if (typeof wx.requirePrivacyAuthorize !== 'function') return resolve(true);
    try {
      wx.requirePrivacyAuthorize({ success: () => resolve(true), fail: () => reject(new Error(message)) });
    } catch (_) {
      resolve(true);
    }
  });
}
module.exports = { grant };
