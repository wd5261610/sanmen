function clean(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('请先选择微信昵称');
  return value.trim();
}
function profileUpdate(profile, value) {
  if (!profile || !Number.isInteger(profile.version) || !profile.memberId) throw new Error('会员资料已变化，请重新打开');
  return { version: profile.version, name: clean(value), phone: profile.phone || '', bio: profile.bio || '', gender: profile.gender || '保密', birthday: profile.birthday || '' };
}
function review({ initial = '', onState = () => {}, timeoutMs = 10000 } = {}) {
  let current = '', checking = '', approved = '', rejected = '', timer, disposed = false, expired = false;
  const waiters = new Set();
  function settle(error) { for (const w of waiters) error ? w.reject(error) : w.resolve(approved); waiters.clear(); }
  function state(error = '') { onState({ reviewing: Boolean(checking), error }); }
  function finish(pass, timeout) {
    if (disposed || !checking) return;
    clearTimeout(timer);
    const candidate = checking; checking = '';
    if (pass && !timeout && candidate === current) { approved = candidate; rejected = ''; state(); settle(); }
    else { expired = Boolean(timeout); rejected = candidate; approved = ''; const error = new Error(timeout ? '微信昵称检测超时，请关闭后重新选择' : '昵称未通过微信检测，请重新选择'); state(error.message); settle(error); }
  }
  function input(value) {
    if (disposed || checking || expired) return;
    const next = typeof value === 'string' ? value.trim() : '';
    if (next === current && !rejected) return;
    current = next;
    approved = ''; rejected = ''; state();
  }
  function blur(value) {
    if (disposed || checking || expired) return;
    try { current = clean(value); } catch { current = ''; state(); return; }
    if (current === initial || current === approved) return;
    checking = current; state(); timer = setTimeout(() => finish(false, true), timeoutMs);
  }
  function confirm(value) {
    if (disposed) return Promise.reject(new Error('昵称设置已取消'));
    if (expired) return Promise.reject(new Error('微信昵称检测超时，请关闭后重新选择'));
    let candidate; try { candidate = clean(value); } catch (error) { return Promise.reject(error); }
    if (checking && candidate !== checking) return Promise.reject(new Error('昵称已变化，请重新选择'));
    if (rejected === candidate) return Promise.reject(new Error('请重新选择微信昵称后再试'));
    if (candidate === initial || candidate === approved) return Promise.resolve(candidate);
    if (!checking) blur(candidate);
    return new Promise((resolve, reject) => waiters.add({ resolve, reject }));
  }
  function dispose() { disposed = true; clearTimeout(timer); checking = ''; settle(new Error('昵称设置已取消')); }
  return { input, blur, confirm, verdict: detail => finish(detail?.pass === true, detail?.timeout === true), dispose };
}
module.exports = { clean, profileUpdate, review };
