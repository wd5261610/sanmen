// 注册后一次性「完善姓名」引导。
//
// 背景：微信登录只换 openid，拿不到昵称（微信已不允许静默获取），所以新会员一律叫
// 「微信会员」。这个名字不影响绑定、发券、激活、下单、出海报 —— 业务全部走内部 id，
// 只影响后台辨认：一屏十几个「微信会员」，谁是谁看不出来，连邀请赠券的摘要也写成
// 「邀请赠券：微信会员」。
//
// 因此这里只做一件事：注册成功后弹一次可编辑的输入框，让本人顺手填姓名；
// 点「以后再说」就记一笔，永不再问（按会员 id 各记各的，换账号不会互相顶掉）。
const api = require('./api');

const DEFAULT_NAME = '微信会员';
const STORE_PREFIX = 'fhboss-name-prompt:';
const MAX_LENGTH = 30;

// 读写失败时按「已提示过」处理：宁可少弹一次，也不要在存储异常时每次登录都弹。
function askedBefore(memberId) {
  try {
    return typeof wx.getStorageSync === 'function' ? Boolean(wx.getStorageSync(STORE_PREFIX + memberId)) : true;
  } catch (_) {
    return true;
  }
}
function markAsked(memberId) {
  try {
    if (typeof wx.setStorageSync === 'function') wx.setStorageSync(STORE_PREFIX + memberId, Date.now());
  } catch (_) {}
}
function needsName(profile) {
  const name = String((profile && profile.name) || '').trim();
  return !name || name === DEFAULT_NAME;
}
function cleanName(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  return name ? name.slice(0, MAX_LENGTH) : '';
}
function ask() {
  return new Promise(resolve => {
    wx.showModal({
      title: '完善会员姓名',
      content: '填写后，订单、海报和邀请人那边都会显示你的名字（可随时在“我的”里修改）。',
      editable: true,
      placeholderText: '请输入姓名',
      confirmText: '保存',
      cancelText: '以后再说',
      success: result => resolve(result || { cancel: true }),
      fail: () => resolve({ cancel: true })
    });
  });
}
/**
 * 需要时弹一次姓名引导。
 * options.profile  已知资料（登录返回的 profile 只有 id/name/memberId，缺 version，仍会再取一次）
 * options.load/save 供测试注入，默认走 member/profile 接口
 * 返回 'saved' | 'skipped' | 'unchanged' | 'asked' | 'failed' | 'unavailable'
 */
function maybePrompt(options = {}) {
  const load = options.load || (() => api.request('member/profile', 'GET', undefined, true, { silent: true }));
  const save = options.save || (values => api.request('member/profile', 'PUT', values, true));
  const ready = options.profile === undefined ? Promise.resolve().then(load).catch(() => null) : Promise.resolve(options.profile);
  return ready.then(profile => {
    if (!profile || !profile.memberId) return 'unavailable';
    if (!needsName(profile)) {
      markAsked(profile.memberId);
      return 'unchanged';
    }
    if (options.force !== true && askedBefore(profile.memberId)) return 'asked';
    return ask().then(result => {
      const name = result && result.confirm ? cleanName(result.content) : '';
      // 跳过、或点了保存却没填内容，都算「问过了」，不再拿同一个弹窗烦人。
      if (!name) {
        markAsked(profile.memberId);
        return 'skipped';
      }
      return Promise.resolve(save({
        version: profile.version,
        name,
        phone: profile.phone || '',
        bio: profile.bio || '',
        gender: profile.gender || '保密',
        birthday: profile.birthday || ''
      })).then(() => {
        markAsked(profile.memberId);
        return 'saved';
      }).catch(error => {
        markAsked(profile.memberId);
        if (typeof wx.showToast === 'function') wx.showToast({ title: error && error.message ? error.message : '姓名保存失败，可稍后在“我的”里填写', icon: 'none' });
        return 'failed';
      });
    });
  });
}

module.exports = { maybePrompt, needsName, cleanName, defaultName: DEFAULT_NAME };
