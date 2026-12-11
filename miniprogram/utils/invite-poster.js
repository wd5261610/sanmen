const { grant } = require('./privacy');
const POSTER_WIDTH = 750;
const POSTER_HEIGHT = 1070;

function cleanName(value) { return Array.from(String(value || '微信会员').replace(/[\r\n\t]/g, '')).slice(0, 16).join(''); }

function saveQrImage(invitation) {
  const image = invitation?.image;
  if (!/^[a-f0-9]{24}$/.test(invitation?.code || '') || !['trial','release'].includes(image?.environment)
    || !['image/png','image/jpeg'].includes(image?.mime) || typeof image.base64 !== 'string'
    || image.base64.length > 2800000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64)) return Promise.reject(new Error('邀请图片格式异常，请重试'));
  if (!wx.env?.USER_DATA_PATH || typeof wx.getFileSystemManager !== 'function') return Promise.resolve('data:' + image.mime + ';base64,' + image.base64);
  const filePath = wx.env.USER_DATA_PATH + '/invite-' + image.environment + '-' + invitation.code + (image.mime === 'image/png' ? '.png' : '.jpg');
  return new Promise((resolve, reject) => wx.getFileSystemManager().writeFile({ filePath, data: image.base64, encoding: 'base64',
    success: () => resolve(filePath), fail: () => reject(new Error('邀请图片保存失败，请重试')) }));
}

function imageInfo(src, label) { return new Promise((resolve, reject) => wx.getImageInfo({ src, success: result => resolve(result), fail: () => reject(new Error((label || '海报素材') + '读取失败，请重试')) })); }
// 代码包内图片在真机上用根路径不一定被 getImageInfo 认，补一条相对路径再试。
function asset(name, label) {
  const candidates = ['/assets/' + name, '../../assets/' + name];
  const attempt = index => imageInfo(candidates[index], label).catch(error => index + 1 < candidates.length ? attempt(index + 1) : Promise.reject(error));
  return attempt(0);
}

// 统一给两种 canvas 上下文兜一层：Canvas 2D 用属性赋值，旧接口用 setXxx 方法。
function paint(ctx, parts, invitation) {
  const setFill = color => { if (typeof ctx.setFillStyle === 'function') ctx.setFillStyle(color); else ctx.fillStyle = color; };
  const setFont = size => { if (typeof ctx.setFontSize === 'function') ctx.setFontSize(size); else ctx.font = size + 'px sans-serif'; };
  const align = value => { if (typeof ctx.setTextAlign === 'function') ctx.setTextAlign(value); else ctx.textAlign = value; };

  setFill('#edf6fc'); ctx.fillRect(0, 0, POSTER_WIDTH, POSTER_HEIGHT);
  if (parts.waves) ctx.drawImage(parts.waves.src, 0, 0, POSTER_WIDTH, POSTER_HEIGHT);
  else if (typeof ctx.createLinearGradient === 'function') {
    const gradient = ctx.createLinearGradient(0, 0, POSTER_WIDTH, POSTER_HEIGHT);
    gradient.addColorStop(0, '#d6e8f2'); gradient.addColorStop(1, '#f5fbff');
    setFill(gradient); ctx.fillRect(0, 0, POSTER_WIDTH, POSTER_HEIGHT);
  }
  // 品牌标志按素材真实比例绘制（渔洲易选为约 2.24:1），固定 200×120 会把标志拉变形
  if (parts.brand) {
    const brandWidth = 224;
    const brandHeight = Math.max(1, Math.round(brandWidth * (parts.brand.height || 114) / (parts.brand.width || 256)));
    ctx.drawImage(parts.brand.src, Math.round((POSTER_WIDTH - brandWidth) / 2), 80 + Math.round((120 - brandHeight) / 2), brandWidth, brandHeight);
  } else {
    align('center'); setFill('#1454a4'); setFont(48); ctx.fillText('渔洲易选', 375, 145);
  }

  align('center'); setFill('#273d55'); setFont(36);
  let name = cleanName(invitation.name);
  if (typeof ctx.measureText === 'function') { while (name.length && ctx.measureText(name).width > 650) name = Array.from(name).slice(0, -1).join(''); }
  ctx.fillText(name, 375, 275);
  setFont(32); setFill('#1454a4'); ctx.fillText('邀请你加入渔洲易选会员', 375, 330);
  ctx.drawImage(parts.qr.src, 160, 380, 430, 430);

  setFill('#536e89'); setFont(26);
  // 赠券金额固定（后端规则下发）：够券才在海报上承诺，避免印出兑现不了的 200 券
  const giftText = String(invitation.giftAmountYuan || '').replace(/\.00$/, '');
  const hasGift = invitation.giftReady !== false && /^\d+(\.\d{1,2})?$/.test(giftText) && Number(giftText) > 0;
  let y = 865;
  ctx.fillText('微信扫一扫，确认邀请人后登录', 375, y);
  if (hasGift) {
    y += 50; setFill('#1454a4'); setFont(30);
    ctx.fillText('新会员注册即得 ' + giftText + ' 抵扣券', 375, y);
    y += 42; setFill('#536e89'); setFont(24);
    ctx.fillText('仅新会员首次注册可绑定', 375, y);
  } else {
    y += 45; ctx.fillText('仅新会员首次注册可绑定', 375, y);
  }
  y += 50; setFont(24); ctx.fillText(invitation.environment === 'trial' ? '内测邀请 · 需具备体验权限' : '渔洲易选商城', 375, y);
  y += 50; setFont(22); ctx.fillText('邀请人编号尾号 ' + invitation.memberNumberTail, 375, y);
}

// 旧版 canvas 在真机上偶尔既不回调 success 也不回调 fail，统一加截止时间，避免面板永久停在「生成中」。
function withDeadline(run, timeoutMessage, ms = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false, timer = 0;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
      fn(value);
    };
    if (typeof setTimeout === 'function') timer = setTimeout(() => finish(reject, new Error(timeoutMessage)), ms);
    try { run(value => finish(resolve, value), value => finish(reject, value)); }
    catch (error) { finish(reject, new Error('海报绘制失败：' + ((error && error.message) || '未知原因'))); }
  });
}

function canvasNode(page) {
  return new Promise((resolve, reject) => {
    if (typeof wx.createSelectorQuery !== 'function') return reject(new Error('no-canvas-2d'));
    let settled = false, timer = 0;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
      fn(value);
    };
    if (typeof setTimeout === 'function') timer = setTimeout(() => done(reject, new Error('no-canvas-2d')), 2000);
    try {
      let query = wx.createSelectorQuery();
      if (page && typeof query.in === 'function') query = query.in(page);
      query.select('#invitePoster').fields({ node: true, size: true }).exec(result => {
        const node = result && result[0] && result[0].node;
        if (node && typeof node.getContext === 'function') done(resolve, node);
        else done(reject, new Error('no-canvas-2d'));
      });
    } catch (error) { done(reject, new Error('no-canvas-2d')); }
  });
}

function loadImage(node, sources) {
  const list = Array.isArray(sources) ? sources.filter(Boolean) : [sources];
  const attempt = index => new Promise((resolve, reject) => {
    if (index >= list.length) return reject(new Error('海报素材读取失败，请重试'));
    const image = node.createImage();
    image.onload = () => resolve(image);
    image.onerror = () => attempt(index + 1).then(resolve, reject);
    image.src = list[index];
  });
  return attempt(0);
}

// Canvas 2D：微信当前推荐接口，真机（尤其 iOS）比旧 createCanvasContext 稳定得多。
async function renderWithCanvas2d(node, invitation, qrPath) {
  node.width = POSTER_WIDTH; node.height = POSTER_HEIGHT;
  const ctx = node.getContext('2d');
  // 2D 的 Image 直接认代码包路径；再退回相对路径，最后用 getImageInfo 的临时路径兜底。
  const asAsset = name => loadImage(node, ['/assets/' + name, 'assets/' + name, '../../assets/' + name])
    .then(image => ({ src: image, width: image.width, height: image.height }));
  const [waves, brand, qr] = await Promise.all([
    asAsset('share-waves.png').catch(() => null),
    asAsset('brand-yuzhou.png').catch(() => null),
    loadImage(node, [qrPath]).then(image => ({ src: image, width: image.width, height: image.height }))
  ]);
  paint(ctx, { waves, brand, qr }, invitation);
  return withDeadline((resolve, reject) => wx.canvasToTempFilePath({
    canvas: node, destWidth: POSTER_WIDTH, destHeight: POSTER_HEIGHT, fileType: 'png',
    success: result => resolve(result.tempFilePath),
    fail: error => reject(new Error('海报导出失败：' + ((error && error.errMsg) || '未知原因')))
  }), '海报导出超时，请重试');
}

async function renderWithLegacy(page, invitation, qrPath) {
  if (typeof wx.createCanvasContext !== 'function' || typeof wx.canvasToTempFilePath !== 'function') return '';
  const asPart = promise => promise.then(info => ({ src: info.path, width: info.width, height: info.height }));
  const [waves, brand, qr] = await Promise.all([
    asPart(asset('share-waves.png', '海报底图')).catch(() => null),
    asPart(asset('brand-yuzhou.png', '品牌标识')).catch(() => null),
    asPart(imageInfo(qrPath, '邀请二维码'))
  ]);
  const ctx = wx.createCanvasContext('invitePoster', page);
  paint(ctx, { waves, brand, qr }, invitation);
  return withDeadline((resolve, reject) => ctx.draw(false, () => wx.canvasToTempFilePath({
    canvasId: 'invitePoster', destWidth: POSTER_WIDTH, destHeight: POSTER_HEIGHT, fileType: 'png',
    success: result => resolve(result.tempFilePath),
    fail: error => reject(new Error('海报导出失败：' + ((error && error.errMsg) || '未知原因')))
  }, page)), '海报导出超时，请重试');
}

async function renderPoster(page, invitation, qrPath) {
  let node = null;
  try { node = await canvasNode(page); } catch (_) { node = null; }
  if (node) {
    try { return await renderWithCanvas2d(node, invitation, qrPath); }
    catch (error) { if (/邀请二维码/.test(error.message)) throw error; }
  }
  return renderWithLegacy(page, invitation, qrPath);
}

function saveToAlbum(filePath) {
  if (!filePath || typeof wx.saveImageToPhotosAlbum !== 'function') return Promise.reject(new Error('请在微信客户端中保存海报'));
  return grant(wx, '请先阅读并同意《小程序用户隐私保护指引》，再保存海报到相册').then(() => new Promise((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath, success: resolve,
    fail: error => reject(new Error(/auth|deny|denied/i.test(error?.errMsg || '') ? '保存未完成，可在微信中允许保存到相册后重试' : '海报未保存，请重试')) })));
}

module.exports = { cleanName, saveQrImage, renderPoster, saveToAlbum };
