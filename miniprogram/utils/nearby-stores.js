function validPoint(point) { return Boolean(point && typeof point.latitude === 'number' && typeof point.longitude === 'number' && Number.isFinite(point.latitude) && Number.isFinite(point.longitude) && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180); }
function distanceMeters(a, b) {
  if (!validPoint(a) || !validPoint(b)) return null;
  const rad = Math.PI / 180, lat = (b.latitude - a.latitude) * rad, lng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(lat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(lng / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, h))));
}
function rankStores(stores, point) {
  const rows = stores.map((row, index) => { const distance = distanceMeters(point, row); return { ...row, distance, distanceText: distance === null ? '' : distance < 1000 ? Math.round(distance) + '米' : (distance / 1000).toFixed(1) + '公里', nearest: false, locationReady: validPoint(row), sortIndex: index }; });
  if (validPoint(point)) rows.sort((a, b) => (a.distance === null ? Infinity : a.distance) - (b.distance === null ? Infinity : b.distance) || a.sortIndex - b.sortIndex);
  if (rows[0] && rows[0].distance !== null) rows[0].nearest = true;
  return rows;
}
function locationError(detail) {
  const reason = String(detail && detail.errMsg || '');
  if (/privacy/i.test(reason)) return { state: 'privacy', message: '同意位置隐私授权后，可推荐最近门店' };
  if (/requiredPrivateInfos|not declared|api scope|no permission to|unsupported/i.test(reason)) return { state: 'unavailable', message: '定位服务暂不可用，仍可浏览门店' };
  if (/deny|denied|auth|permission|scope/i.test(reason)) return { state: 'denied', message: '未开启定位，仍可浏览全部门店' };
  return { state: 'failed', message: '暂未获取到位置，仍可浏览门店' };
}
function requestLocation(platform, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, point) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(point); };
    const timer = setTimeout(() => finish({ state: 'failed', message: '定位超时，仍可浏览全部门店' }), timeoutMs);
    const fail = detail => finish(locationError(detail));
    const locate = () => {
      if (settled) return;
      try {
        if (typeof platform.getLocation !== 'function') { finish({ state: 'unavailable', message: '请在微信中开启定位，推荐最近门店' }); return; }
        platform.getLocation({ type: 'gcj02', success: point => validPoint(point) ? finish(null, { latitude: point.latitude, longitude: point.longitude }) : finish({ state: 'failed', message: '定位结果无效，请重新定位' }), fail });
      } catch (_) { fail(); }
    };
    try { if (typeof platform.requirePrivacyAuthorize === 'function') platform.requirePrivacyAuthorize({ success: locate, fail }); else locate(); } catch (_) { fail(); }
  });
}
function privacySetting(platform, timeoutMs = 6000) {
  if (typeof platform.getPrivacySetting !== 'function') return Promise.resolve({ needAuthorization: false });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(result); };
    const timer = setTimeout(() => finish({ state: 'failed', message: '隐私授权检查超时，可稍后重新定位' }), timeoutMs);
    try { platform.getPrivacySetting({ success: result => finish(null, result), fail: error => finish(locationError(error)) }); } catch (_) { finish({ state: 'failed', message: '暂时无法检查位置授权，可稍后重新定位' }); }
  });
}
module.exports = { validPoint, distanceMeters, rankStores, requestLocation, privacySetting };
