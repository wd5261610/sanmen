const memory = new Map();
const validCode = value => typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value);
function key(scope) {
  let appId = 'preview';
  try { appId = wx.getAccountInfoSync().miniProgram.appId || appId; } catch (_) {}
  return 'fhboss-pending-invitation:' + scope + ':' + appId;
}
function peek(scope) {
  const id = key(scope);
  if (memory.has(id)) return memory.get(id);
  let saved; try { saved = wx.getStorageSync(id); } catch (_) {}
  const value = saved?.invalid ? { code: '', invalid: true } : validCode(saved?.code) ? { code: saved.code.toLowerCase(), invalid: false } : null;
  if (value) memory.set(id, value);
  return value;
}
function capture(input, scope) {
  const query = input?.query && typeof input.query === 'object' ? input.query : input || {};
  let candidate, supplied = Object.prototype.hasOwnProperty.call(query, 'invite');
  if (supplied) candidate = query.invite;
  else if (typeof query.scene === 'string') {
    let scene; try { scene = decodeURIComponent(query.scene); } catch { scene = query.scene; }
    if (/^i=/i.test(scene)) { supplied = true; candidate = scene.slice(2); }
  }
  if (!supplied) return false;
  const value = validCode(candidate) ? { code: candidate.toLowerCase(), invalid: false } : { code: '', invalid: true };
  memory.set(key(scope), value);
  try { wx.setStorageSync(key(scope), value); } catch (_) {}
  return true;
}
function clear(scope, expectedCode) {
  const previous = peek(scope);
  if (expectedCode !== undefined && previous?.code !== expectedCode) return false;
  memory.delete(key(scope)); try { wx.removeStorageSync(key(scope)); } catch (_) {}
  return true;
}
module.exports = { capture, peek, clear, validCode };
