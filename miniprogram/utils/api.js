const config = require('../config/api');
const device = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : { platform: 'devtools' };
// useRemote 时模拟器与真机统一走线上服务器，供体验版实测真实在线支付
const baseUrl = !config.useRemote && config.deviceBaseUrl && device.platform !== 'devtools' ? config.deviceBaseUrl : config.baseUrl;
const cdnBaseUrl = config.cdnBaseUrl || baseUrl;
const remoteAssets = new Set(config.remoteAssets || []);
function assetBase(url) { return remoteAssets.has(url) || url.indexOf('/uploads/') === 0 ? cdnBaseUrl : baseUrl; }
const localImages = new Map(), imageRequests = new Map();
let token = '';
let loginPromise;
let localMemberId = '', switchPromise;
let authPromise, authState, authCheckedAt = 0, sessionKey = '', expiresAt = 0, epoch = 0;
let consentKey = '';
let lastInvitation = null;
function enabled() { return typeof wx.request === 'function'; }
// 图片：/uploads/ 下的原图动辄 1MB 起步，列表一屏就能吃好几 MB。
// 服务器支持 /uploads/s<宽>/<文件名>.<格式> 的按需缩图（磁盘缓存、同尺寸只算一次），
// 这里统一把原图地址换成对应宽度的变体；宽度不传就交给调用方决定（保持原图）。
const variantWidths = [120, 160, 240, 320, 400, 480, 500, 600, 720, 800, 1000, 1200, 1440];
function sizedPath(url, width, format) {
  if (!width || !url || url.indexOf('/uploads/') !== 0) return url;
  const match = /^\/uploads\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(url);
  if (!match) return url;
  const ext = format === 'png' ? 'png' : format === 'webp' ? 'webp' : 'jpg';
  if (variantWidths.indexOf(Number(width)) < 0) return url;
  const stem = match[1].replace(/\.[A-Za-z0-9]+$/, '');
  return '/uploads/s' + Number(width) + '/' + stem + '.' + ext;
}
/**
 * 取图片的本地缓存路径。命中 Map 不代表文件还在——USER_DATA_PATH 只有 10MB，
 * 系统回收、开发者工具清理、模拟器超限都会把文件删掉，而 Map 里仍留着死路径，
 * 结果就是整页商品图一片空白。所以命中后校验一次文件是否真的存在，
 * 不存在就作废缓存、回落到远程地址重新加载。
 */
function cachedPath(url) {
  const cached = localImages.get(url);
  if (!cached) return '';
  try { wx.getFileSystemManager().accessSync(cached); return cached; } catch (error) { localImages.delete(url); return ''; }
}
function image(url, width, format) {
  const cached = cachedPath(url);
  if (cached) return cached;
  if (!url) return url;
  if (remoteAssets.has(url)) return assetBase(url) + url;
  if (url.indexOf('/uploads/') !== 0) return url;
  return assetBase(url) + sizedPath(url, width, format);
}
/**
 * 视频地址：不走图片那套缩图变体（/uploads/s500/xx.jpg 只对图片有意义），
 * 直接拼 API 域名。用 api 域名而不是 CDN，是因为小程序的 downloadFile 合法域名里
 * 只登记了 api.haohuomall.cn，视频换域名会被拦。
 */
function video(url) {
  if (!url) return '';
  if (/^https?:/i.test(url)) return url;
  return baseUrl + url;
}
// 列表卡片：双列 340rpx ≈ 500 物理像素，再大就是白等流量
const listImageWidth = 500;
// 详情大图：1200 足够看清细节，原图（常见 2000+）没必要
const detailImageWidth = 1200;
function product(item, width) { const size = width || listImageWidth; return { ...item, image: image(item.image, size), mainImages: (item.mainImages || []).map(url => image(url, size)), detailImages: (item.detailImages || []).map(url => image(url, detailImageWidth)), skus: (item.skus || []).map(s => ({ ...s, image: image(s.image, 240), heroImage: image(s.image, detailImageWidth), mainImages: (s.mainImages || []).map(url => image(url, detailImageWidth)), detailImages: (s.detailImages || []).map(url => image(url, detailImageWidth)) })), pickupPrice: item.pickupPrice !== undefined ? item.pickupPrice : item.memberPrice, deliveryPrice: item.deliveryFromPrice || item.memberPrice }; }
function loadImage(url) {
  const cached = cachedPath(url);
  if (cached) return Promise.resolve(cached);
  if (imageRequests.has(url)) return imageRequests.get(url);
  const pending = new Promise((resolve, reject) => wx.request({
    url: /^https?:\/\//.test(url) ? url : assetBase(url) + url, method: 'GET', responseType: 'arraybuffer', timeout: 12000,
    header: { accept: 'image/png,image/jpeg,image/webp' },
    success(response) {
      try {
        if (response.statusCode !== 200) throw new Error('图片请求失败：' + response.statusCode);
        const bytes = new Uint8Array(response.data);
        const png = bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
        const jpg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
        const webp = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
        if (!png && !jpg && !webp) throw new Error('图片内容不是PNG、JPEG或WebP');
        const filePath = wx.env.USER_DATA_PATH + '/fhboss-' + url.split('/').pop();
        wx.getFileSystemManager().writeFile({ filePath, data: response.data,
          success() { localImages.set(url, filePath); resolve(filePath); },
          fail(error) { reject(new Error('图片保存失败：' + (error.errMsg || '请重试'))); }
        });
      } catch (error) { reject(error); }
    },
    fail(error) { reject(new Error('图片加载失败：' + (error.errMsg || '网络未连接'))); }
  }));
  const tracked = pending.finally(() => imageRequests.delete(url));
  imageRequests.set(url, tracked);
  return tracked;
}
function prepareImages(data, path) {
  // 原生图片组件读取本机文件，网络仍使用已连接的 wx.request。
  // 浏览器预览继续使用 HTTP 图片；原始业务数据不改写。
  if (!wx.env || !wx.env.USER_DATA_PATH || typeof wx.getFileSystemManager !== 'function') return Promise.resolve(data);
  const urls = new Set();
  function visit(value) {
    if (typeof value === 'string' && (remoteAssets.has(value) || /^\/uploads\/[a-zA-Z0-9_.\/-]+\.(png|jpg|jpeg|webp)$/.test(value))) urls.add(value);
    else if (value && typeof value === 'object') Object.entries(value).forEach(([key, child]) => { if (!['skus', 'detailImages', 'mainImages'].includes(key) || /^shop\/products\/[^/]+$/.test(path)) visit(child); });
  }
  visit(data);
  const pageArtwork = path === 'shop/discover'
    ? ['/assets/discover-lobster-banner.png']
    : /^shop\/products\/gift-(2000|5000|10000)$/.test(path)
      ? ['/assets/detail-yellowfish.png', '/assets/detail-soy-visible.png'] : [];
  pageArtwork.filter(url => remoteAssets.has(url)).forEach(url => urls.add(url));
  if (path === 'shop/home' && remoteAssets.has('/assets/seafood-banner.png')) urls.add('/assets/seafood-banner.png');
  if (path === 'shop/products/gift-2000' && remoteAssets.has('/assets/detail-hero-photo.png')) urls.add('/assets/detail-hero-photo.png');
  // 图片少（详情页、礼品页，通常 ≤16 张）：等预热完再交数据，首帧直接是本机文件。
  // 图片多（列表页，易货 141 张、好物优选上千张）：预热挪到后台，数据立刻返回。
  // 易货专区以前就是被这里卡住 —— 141 张约 6MB、4 张一批串行下载，慢网几十秒，
  // 数据一直不到位，页面只能显示「该分类暂无易货商品」。
  // 只预热前 16 张：<image> 自己会拉图，全量预下载等于把同样的图再拉一遍，流量翻倍。
  const wanted = [...urls];
  const list = wanted.slice(0, 16);
  const warm = list.reduce((pending, _, index) => index % 4 ? pending : pending.then(() => Promise.all(list.slice(index, index + 4).map(url => loadImage(url).catch(error => console.warn('[商城图片]', url, error.message))))), Promise.resolve()).then(() => data);
  if (wanted.length <= 16) return warm;
  warm.catch(() => {});
  return Promise.resolve(data);
}
function query(values) { return Object.keys(values).filter(k => values[k] !== '' && values[k] !== undefined).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(values[k])).join('&'); }
function raw(path, method, data, authToken) {
  if (['android', 'ios'].includes(device.platform) && !config.deviceBaseUrl && /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(baseUrl)) {
    return Promise.reject(new Error('真机调试地址未配置，请在电脑启动真机调试服务后重新扫码'));
  }
  return new Promise((resolve, reject) => wx.request({
    url: baseUrl + '/api/' + path, method: method || 'GET', data, timeout: path === 'member/invitation/qrcode' ? 35000 : 12000,
    header: { 'content-type': 'application/json', ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) },
    success(response) {
      if (response.statusCode >= 200 && response.statusCode < 300 && response.data && response.data.code === 0) resolve(response.data.data);
      else {
        // 网关错误（502/504）返回的是 nginx 的错误页而不是我们的 JSON，解析不出 message。
        // 之前一律兜底成「服务请求失败」，服务重启那一刻用户只看到四个字的废话；这里按状态码分开说话。
        const payload = response.data && typeof response.data === 'object' ? response.data : null;
        const gateway = response.statusCode >= 500;
        const message = payload && payload.message ? payload.message
          : gateway ? '商城服务正在升级或重启，请稍后重试'
          : payload ? '服务请求失败，请稍后重试' : '商城服务返回异常，请稍后重试';
        const error = new Error(message);
        error.status = response.statusCode; error.gateway = gateway;
        reject(error);
      }
    },
    fail(detail) {
      const reason = detail && detail.errMsg || 'request:fail';
      const domain = /not in domain|domain list|url not.*domain|合法域名/i.test(reason);
      const refused = /ERR_CONNECTION_REFUSED|ECONNREFUSED|connection refused/i.test(reason);
      const timeout = /timeout|timed out/i.test(reason);
      const message = domain ? '当前商城地址未通过微信域名校验，请检查本地调试设置' : refused ? '无法连接商城接口：连接被拒绝，请确认商城服务连接' : timeout ? '商城接口连接超时，请稍后重试' : config.deviceBaseUrl && device.platform !== 'devtools' ? '无法连接商城服务，请确认手机与电脑在同一局域网，且电脑真机调试服务已启动' : '暂时无法连接商城服务，请稍后重试';
      const error = new Error(message);
      error.networkFailure = true; error.networkRetryable = !domain; error.networkReason = reason;
      error.requestPath = path.split('?')[0]; error.baseUrl = baseUrl;
      if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn('[商城网络]', JSON.stringify({ at: new Date().toISOString(), baseUrl, path: error.requestPath, reason, platform: device.platform }));
      reject(error);
    }
  }));
}
function authConfig(refresh) {
  if (!refresh && authState && Date.now() - authCheckedAt < 30000) return Promise.resolve(authState);
  if (!authPromise) authPromise = raw('auth/config').then(state => {
    if (!state || !['wechat', 'local-demo'].includes(state.mode)) throw new Error('登录服务配置异常');
    authState = state; authCheckedAt = Date.now(); return state;
  }).finally(() => { authPromise = null; });
  return authPromise;
}
function storage(action, value) {
  try {
    if (action === 'read' && typeof wx.getStorageSync === 'function') return wx.getStorageSync(sessionKey);
    if (action === 'save' && typeof wx.setStorageSync === 'function') wx.setStorageSync(sessionKey, value);
    if (action === 'clear' && typeof wx.removeStorageSync === 'function') wx.removeStorageSync(sessionKey);
  } catch (_) {}
}
function clearSession() { token = ''; expiresAt = 0; storage('clear'); }
function wxCode() {
  return new Promise((resolve, reject) => {
    if (typeof wx.login !== 'function') { reject(new Error('请在微信开发者工具或微信客户端中登录')); return; }
    wx.login({ timeout: 10000, success: r => r.code ? resolve(r.code) : reject(new Error('微信未返回登录凭证，请重试')), fail: () => reject(new Error('微信登录失败，请检查微信连接后重试')) });
  });
}
function login(options = {}) {
  if (loginPromise) return loginPromise;
  const generation = epoch;
  let acceptedVersion = '';
  let submittedInvite = '';
  lastInvitation = null;
  const pending = authConfig().then(state => {
    if (!state.configured || (state.mode === 'local-demo' && !state.localDemo)) throw new Error('微信登录尚未配置，请先配置服务端测试号 AppSecret');
    const key = 'fhboss-session:' + baseUrl + ':' + state.mode + ':' + (state.appId || '');
    if (key !== sessionKey) { token = ''; expiresAt = 0; localMemberId = ''; sessionKey = key; const saved = storage('read'); if (state.mode === 'local-demo' && state.localTestSwitch && typeof saved?.localMemberId === 'string') localMemberId = saved.localMemberId; if (saved && (!saved.localMemberId || saved.localMemberId === 'demo-member' || state.localTestSwitch) && /^[a-f0-9]{64}$/.test(saved.token) && saved.expiresAt > Date.now() + 10000) { token = saved.token; expiresAt = saved.expiresAt; } }
    if (state.mode === 'local-demo' && !state.localTestSwitch && localMemberId && localMemberId !== 'demo-member') { clearSession(); localMemberId = ''; }
    if (state.mode === 'wechat') {
      if (typeof wx.getAccountInfoSync !== 'function') throw new Error('请在微信开发者工具或微信客户端中登录');
      const appId = wx.getAccountInfoSync().miniProgram.appId;
      if (appId !== state.appId) { clearSession(); throw new Error('当前小程序 AppID 与服务端不一致，请核对测试号配置'); }
    }
    if (state.mode === 'wechat') consentKey = 'fhboss-login-consent:' + baseUrl + ':' + state.appId;
    if (state.invitationEnabled) {
      const invitations = require('./invitation-pending'), pending = invitations.peek(baseUrl);
      if (pending && (!options.inviteCode || pending.invalid)) throw Object.assign(new Error('请先确认邀请人并使用微信登录'), { code: 'LOGIN_REQUIRED', status: 401 });
      if (options.inviteCode) {
        if (!invitations.validCode(options.inviteCode)) throw new Error('邀请标识格式不正确');
        if (pending && pending.code !== options.inviteCode.toLowerCase()) throw Object.assign(new Error('邀请人已变化，请重新确认'), { code: 'LOGIN_REQUIRED', status: 401 });
        submittedInvite = options.inviteCode.toLowerCase();
      }
    } else if (options.inviteCode) throw new Error('邀请服务尚未就绪，请稍后重试');
    if (token && expiresAt > Date.now() + 10000 && !submittedInvite) return { token, expiresAt };
    clearSession();
    if (state.mode === 'wechat') {
      const version = state.loginNoticeVersion;
      consentKey = 'fhboss-login-consent:' + baseUrl + ':' + state.appId;
      let saved;
      try { saved = typeof wx.getStorageSync === 'function' ? wx.getStorageSync(consentKey) : null; } catch (_) {}
      if (version && options.agreed !== true && saved?.version !== version) {
        throw Object.assign(new Error('请先使用微信登录'), { code: 'LOGIN_REQUIRED', status: 401 });
      }
      if (version) acceptedVersion = version;
      return wxCode().then(code => raw('auth/wechat', 'POST', { code, appId: state.appId,
        ...(version ? { accepted: true, noticeVersion: version } : {}), ...(submittedInvite ? { inviteCode: submittedInvite } : {}) }));
    }
    if (!config.localDemo) throw new Error('当前小程序未开启本地演示登录');
    return raw('auth/local', 'POST', state.localTestSwitch && localMemberId ? { memberId: localMemberId } : {});
  }).then(data => {
    if (!data || !/^[a-f0-9]{64}$/.test(data.token) || !(data.expiresAt > Date.now())) throw new Error('登录会话异常，请重试');
    if (generation !== epoch) { raw('auth/logout', 'POST', {}, data.token).catch(() => {}); throw new Error('登录已取消'); }
    if (submittedInvite && !['bound', 'existing-member'].includes(data.invitation?.status)) { raw('auth/logout', 'POST', {}, data.token).catch(() => {}); throw new Error('邀请确认结果异常，请联系平台核对后再试'); }
    if (data.mode === 'local-demo' && data.profile && data.profile.id) localMemberId = data.profile.id;
    token = data.token; expiresAt = data.expiresAt; storage('save', { token, expiresAt, ...(localMemberId ? { localMemberId } : {}) });
    if (acceptedVersion && typeof wx.setStorageSync === 'function') {
      try { wx.setStorageSync(consentKey, { version: acceptedVersion }); } catch (_) {}
    }
    lastInvitation = data.invitation || null;
    if (submittedInvite) require('./invitation-pending').clear(baseUrl, submittedInvite);
    return token;
  });
  loginPromise = pending.finally(() => { if (loginPromise === tracked) loginPromise = null; });
  const tracked = loginPromise;
  return tracked;
}
function request(path, method, data, authenticated, options) {
  if (!enabled()) return Promise.resolve(null);
  const pending = !authenticated ? raw(path, method, data) : (switchPromise || Promise.resolve()).then(() => {
    const generation = epoch;
    const current = value => { if (generation !== epoch) throw new Error('会员身份已切换，请重新操作'); return value; };
    return login().then(t => raw(path, method, data, t).catch(error => {
      current();
      if (error.status !== 401) throw error;
      if (token === t) { clearSession(); authCheckedAt = 0; }
      return login().then(fresh => { current(); return raw(path, method, data, fresh); });
    })).then(current);
  });
  // 图片预热是否阻塞由 prepareImages 自己判断：图少就等，图多就后台跑。
  return pending.then(result => prepareImages(result, path)).catch(error => {
    // 浏览型请求（专区列表、商品详情等）传 { silent: true }：拿不到会话时不要强行拉起登录页，
    // 由页面自己降级成游客态。只有用户主动点击的操作才引导授权登录，
    // 否则审核会判「未浏览体验功能即要求授权手机号、头像、昵称」。
    if (error.code === 'LOGIN_REQUIRED' && !(options && options.silent)) require('./login-navigation').open();
    throw error;
  });
}
function logout() {
  if (consentKey && typeof wx.removeStorageSync === 'function') { try { wx.removeStorageSync(consentKey); } catch (_) {} }
  const previous = token; epoch++; clearSession(); localMemberId = ''; loginPromise = null; authState = null; authCheckedAt = 0;
  return previous ? raw('auth/logout', 'POST', {}, previous).catch(error => { if (error.status !== 401) throw new Error('本机已退出，服务端会话撤销失败；请恢复连接后重试'); }) : Promise.resolve();
}
// 仅表示「本机当前持有有效会话」，用于判断扫海报进来的人是不是已经登录过。
// 冷启动时 token 由 authConfig 从本地存储恢复，因此要在 authConfig 之后调用才有意义。
function signedIn() { return Boolean(token && expiresAt > Date.now() + 10000); }
function switchLocalMember(id) {
  if (switchPromise) return Promise.reject(new Error('正在切换会员，请稍候'));
  switchPromise = authConfig(true).then(state => {
    if (!config.localDemo || state.mode !== 'local-demo' || !state.localDemo || !state.localTestSwitch) throw new Error('本地测试会员切换未开启');
    return login().then(previous => {
      const generation = ++epoch; loginPromise = null;
      return raw('auth/local', 'POST', { memberId: id }, previous).then(data => {
        if (!data || data.mode !== 'local-demo' || data.profile?.id !== id || !/^[a-f0-9]{64}$/.test(data.token) || !(data.expiresAt > Date.now())) throw new Error('测试会员会话异常，请重试');
        if (generation !== epoch) { raw('auth/logout', 'POST', {}, data.token).catch(() => {}); throw new Error('会员切换已取消'); }
        token = data.token; expiresAt = data.expiresAt; localMemberId = id;
        storage('save', { token, expiresAt, localMemberId });
        return (previous && previous !== token ? raw('auth/logout', 'POST', {}, previous).catch(() => {}) : Promise.resolve()).then(() => data.profile);
      });
    });
  }).finally(() => { switchPromise = null; });
  return switchPromise;
}
/**
 * 接手服务端下发的新会话。
 *
 * 用在「手机号已属于另一个会员」的场景：后端把当前微信空账号合并到手机号对应的老会员上，
 * 并返回那个会员的新 token。不换 token 的话，后续请求还带着已删除的空账号，
 * 界面会继续显示空资料，看起来像"绑定没生效"。
 */
function adoptSession(data) {
  if (!data || !/^[a-f0-9]{64}$/.test(String(data.token || '')) || !(data.expiresAt > Date.now())) return false;
  epoch++;
  token = data.token; expiresAt = data.expiresAt;
  storage('save', { token, expiresAt, ...(localMemberId ? { localMemberId } : {}) });
  return true;
}
/**
 * 合作方核销点请求。
 *
 * 与会员接口走同一套 raw：只是令牌换成场所账号自己的 token，路径前缀换成 venue/。
 * 场所账号和会员账号完全隔离，绝不共用本地会员登录态——否则合作方手机登过会员号，
 * 核销请求就会被当成会员发出去。
 */
function venue(path, method, data, venueToken) { return raw('venue/' + path, method || 'GET', data, venueToken); }

module.exports = { enabled, request, query, image, video, product, login, baseUrl, authConfig, logout, signedIn, switchLocalMember, adoptSession, venue, lastInvitationResult: () => lastInvitation, listImageWidth, detailImageWidth };
