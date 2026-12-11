/* 渔洲易选商城 H5 公共 API + 工具函数 */
const API_BASE = '';

function api(path, options = {}) {
  const url = API_BASE + path;
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const token = localStorage.getItem('member_token');
  if (token) headers['Authorization'] = 'Bearer ' + token;
  return fetch(url, { ...options, headers })
    .then(async res => {
      const data = await res.json().catch(() => ({ code: -1, message: '服务器返回异常' }));
      if (!res.ok || (data && data.code !== 0)) {
        const err = new Error(data.message || '请求失败');
        err.code = data.code;
        err.data = data;
        throw err;
      }
      return data.data;
    });
}

const ShopAPI = {
  home: () => api('/api/shop/home'),
  products: params => api('/api/shop/products?' + new URLSearchParams(params)),
  product: id => api('/api/shop/products/' + encodeURIComponent(id)),
  discover: params => api('/api/shop/discover?' + new URLSearchParams(params)),
  stores: () => api('/api/shop/offline/stores'),
  profile: () => api('/api/shop/profile'),
  barterHome: () => api('/api/shop/barter/home'),
  decor: scope => api('/api/shop/decor' + (scope ? '?scope=' + encodeURIComponent(scope) : '')),
  // 公开接口：校验邀请码并返回邀请人昵称，无需登录
  invitation: code => api('/api/shop/invitation/' + encodeURIComponent(code))
};

const MemberAPI = {
  login: (memberId) => api('/api/auth/local', { method: 'POST', body: { memberId } }),
  profile: () => api('/api/member/profile'),
  createOrder: body => api('/api/member/orders', { method: 'POST', body }),
  order: id => api('/api/member/orders/' + encodeURIComponent(id)),
  orders: () => api('/api/member/orders'),
  prepay: (orderId, channel, clientType) => api('/api/member/pay/prepay', {
    method: 'POST', body: { orderId, channel, clientType }
  }),
  h5prepay: (orderId, channel) => api('/api/member/pay/h5prepay', {
    method: 'POST', body: { orderId, channel }
  }),
  // 绑定邀请人：成功后会员从未激活变为可下单
  bindInvitation: code => api('/api/member/invitation/bind', { method: 'POST', body: { code } }),

  /* ===== 收货地址 ===== */
  addresses: () => api('/api/member/addresses'),
  createAddress: body => api('/api/member/addresses', { method: 'POST', body }),
  updateAddress: (id, body) => api('/api/member/addresses/' + encodeURIComponent(id), { method: 'PUT', body }),
  deleteAddress: (id, body) => api('/api/member/addresses/' + encodeURIComponent(id), { method: 'DELETE', body }),

  /* ===== 结算 ===== */
  quote: body => api('/api/member/checkout/quote', { method: 'POST', body }),
  createCheckoutOrder: body => api('/api/member/checkout/orders', { method: 'POST', body }),

  /* ===== 订单动作 ===== */
  orderAction: (id, action, body) => api('/api/member/orders/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: body || {} }),

  /* ===== 会员资料 ===== */
  center: () => api('/api/member/center'),
  updateProfile: body => api('/api/member/profile', { method: 'PUT', body }),
  uploadImage: (base64, name) => api('/api/member/upload', { method: 'POST', body: { base64, name } }),

  /* ===== 邀请 ===== */
  invitation: () => api('/api/member/invitation'),
  invitationQr: () => api('/api/member/invitation/qrcode', { method: 'POST', body: {} }),

  /* ===== 权益包 ===== */
  entitlements: () => api('/api/member/entitlements'),
  entitlement: orderId => api('/api/member/entitlements/' + encodeURIComponent(orderId)),

  /* ===== 物流 / 售后 / 反馈 / 消息 ===== */
  express: orderId => api('/api/member/orders/' + encodeURIComponent(orderId) + '/express'),
  refunds: () => api('/api/member/refunds'),
  applyRefund: (orderId, body) => api('/api/member/orders/' + encodeURIComponent(orderId) + '/refund', { method: 'POST', body }),
  messages: () => api('/api/member/messages'),
  requests: () => api('/api/member/requests'),
  submitRequest: body => api('/api/member/requests', { method: 'POST', body }),

  /* ===== 手机号绑定（短信验证码） ===== */
  bindPhoneCode: (phone, code) => api('/api/member/phone/bind-code', { method: 'POST', body: { phone, code } }),

  /* ===== 商家中心 ===== */
  merchant: params => api('/api/member/offline/merchant' + (params ? '?' + new URLSearchParams(params) : '')),
  merchantWithdraw: body => api('/api/member/offline/merchant-withdrawals', { method: 'POST', body }),

  /* ===== 门店核销（会员店员） ===== */
  staffStores: () => api('/api/member/offline/staff'),
  staffInspect: code => api('/api/member/offline/staff/inspect', { method: 'POST', body: { code } }),
  staffRedeem: (orderId, body) => api('/api/member/offline/staff/' + encodeURIComponent(orderId) + '/redeem', { method: 'POST', body }),

  /* ===== 公告 ===== */
  announcements: scope => api('/api/shop/announcements' + (scope ? '?scope=' + encodeURIComponent(scope) : '')),

  /* ===== 钱包 / 门店 ===== */
  wallet: params => api('/api/member/wallet?' + new URLSearchParams(params)),
  store: id => api('/api/shop/offline/stores/' + encodeURIComponent(id)),

  /* ===== 门店订单 ===== */
  offlineQuote: body => api('/api/member/offline/quote', { method: 'POST', body }),
  offlineCreate: body => api('/api/member/offline/orders', { method: 'POST', body }),
  offlineOrders: () => api('/api/member/offline/orders'),
  offlineOrder: id => api('/api/member/offline/orders/' + encodeURIComponent(id)),
  offlinePay: (id, version) => api('/api/member/offline/orders/' + encodeURIComponent(id) + '/pay', { method: 'POST', body: { version } }),
  offlineCancel: (id, version) => api('/api/member/offline/orders/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: { version } }),
  offlineRefund: (id, version, reason) => api('/api/member/offline/orders/' + encodeURIComponent(id) + '/refund', { method: 'POST', body: { version, reason } })
};

/* ===== 拼团（查看） ===== */
const GroupAPI = {
  qualification: () => api('/api/member/group-qualification'),
  openOptions: () => api('/api/member/group-open-options'),
  groups: () => api('/api/member/groups'),
  group: id => api('/api/member/groups/' + encodeURIComponent(id)),
  createGroup: body => api('/api/member/groups', { method: 'POST', body }),
  join: (id, orderId) => api('/api/member/groups/' + encodeURIComponent(id) + '/join', { method: 'POST', body: { orderId } }),
  pay: (id, orderId) => api('/api/member/groups/' + encodeURIComponent(id) + '/pay', { method: 'POST', body: { orderId } }),
  results: () => api('/api/member/group-results'),
  vouchers: () => api('/api/member/group-vouchers'),
  catalog: params => api('/api/member/group-catalog' + (params ? '?' + new URLSearchParams(params) : ''))
};

/* ============ 手机号 + 验证码登录 ============ */
const TOKEN_KEY = 'member_token';

const AuthAPI = {
  config: () => api('/api/auth/config'),
  sendCode: phone => api('/api/auth/sms-send', { method: 'POST', body: { phone } }),
  login: (phone, code) => api('/api/auth/sms-login', { method: 'POST', body: { phone, code } }),
  token: () => localStorage.getItem(TOKEN_KEY) || '',
  signedIn: () => Boolean(localStorage.getItem(TOKEN_KEY)),
  setToken: token => token ? localStorage.setItem(TOKEN_KEY, token) : localStorage.removeItem(TOKEN_KEY),
  logout: async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* 忽略 */ }
    localStorage.removeItem(TOKEN_KEY);
  },
  /* 登录后统一入口：保存 token；若触发了账号合并则用返回的新 token 覆盖 */
  apply(result) {
    if (result && result.token) localStorage.setItem(TOKEN_KEY, result.token);
    return result;
  }
};

function formatMoney(cents) {
  return '¥' + (Number(cents || 0) / 100).toFixed(2);
}

function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function getQuery(name) {
  return new URLSearchParams(location.search).get(name) || '';
}

/** 小程序路径 → H5 路径：/assets/xxx → /h5/assets/xxx；/uploads/xxx 保持（后端托管）；http 保持 */
function toAssetUrl(p) {
  if (!p) return '';
  if (p.startsWith('http://') || p.startsWith('https://') || p.startsWith('data:')) return p;
  if (p.startsWith('/assets/')) return '/h5' + p;
  return p;
}

/* ============ TabBar ============ */
const TAB_BAR = [
  { text: '首页', path: '/h5/index.html', icon: '/h5/assets/icon-home-outline.png', activeIcon: '/h5/assets/icon-home.png' },
  { text: '好物优选', path: '/h5/discover.html', icon: '/h5/assets/icon-discover.png', activeIcon: '/h5/assets/icon-discover-active.png' },
  { text: '线下门店', path: '/h5/offline.html', icon: '/h5/assets/tab-store-yuzhou.png', activeIcon: '/h5/assets/tab-store-yuzhou-active.png', isStore: true },
  { text: '易货交易', path: '/h5/barter.html', icon: '/h5/assets/icon-services.png', activeIcon: '/h5/assets/icon-services-active.png' },
  { text: '我的', path: '/h5/account.html', icon: '/h5/assets/icon-account.png', activeIcon: '/h5/assets/icon-account-active.png' }
];

function renderTabBar() {
  const currentPath = location.pathname;
  let html = '<div class="tab-bar">';
  TAB_BAR.forEach((tab, i) => {
    const active = currentPath === tab.path ? 'active' : '';
    const icon = active ? tab.activeIcon : tab.icon;
    if (tab.isStore) {
      html += `<a class="tab-item ${active}" href="${tab.path}">
        <div class="store-badge"><img class="store-logo" src="${icon}" alt=""></div>
        <span class="tab-label">${tab.text}</span>
      </a>`;
    } else {
      html += `<a class="tab-item ${active}" href="${tab.path}">
        <img class="tab-icon" src="${icon}" alt="">
        <span class="tab-label">${tab.text}</span>
      </a>`;
    }
  });
  html += '</div>';
  document.body.insertAdjacentHTML('beforeend', html);
}

/* ============ 商品卡片（首页列表复用） ============ */
function renderProductCard(p) {
  const id = p.id || p.name;
  const image = toAssetUrl(p.image);
  const name = p.name || '';
  // 小程序商品图按 imageHeight（rpx）配合 scaleToFill 渲染；H5 用同样的高度换算，
  // 避免固定高度 + cover 把图片上下裁掉。
  const imageHeight = Number(p.imageHeight) || 348;
  const retail = Number(p.retailPrice || p.retail || 0);
  const pickup = Number(p.pickupPrice || p.memberPrice || 0);
  const pickupDisabled = Boolean(p.pickupDisabled);
  const deduction = p.deduction || '';
  const tagText = pickupDisabled ? '配送价' : '自提价';

  return `<a class="home-product-card" href="/h5/product.html?id=${encodeURIComponent(id)}">
    <img class="home-product-image" src="${escapeHtml(image)}" alt="" style="height:calc(${imageHeight} * 100vw / 750)" onerror="this.style.background='#eee'">
    <div class="home-product-info">
      <div class="home-product-name">${escapeHtml(name)}</div>
      ${retail > pickup ? `<div class="home-price-row retail-row"><span class="retail-amount">¥ ${retail.toFixed(2)}</span><span class="price-tag retail-tag">零售价</span></div>` : ''}
      <div class="home-price-row member-row">
        <div class="member-amount">
          <span class="price-currency">¥</span>
          <span class="member-price">${pickup.toFixed(2)}</span>
          ${deduction ? `<span class="deduction">(抵${escapeHtml(deduction)})</span>` : ''}
        </div>
        <span class="price-tag member-tag">${tagText}</span>
      </div>
    </div>
  </a>`;
}

/* ============ 推荐人（二维码入口） ============ */
const REF_KEY = 'fhboss_ref';
const REF_PATTERN = /^[a-f0-9]{24}$/i;

const RefAPI = {
  /**
   * 从二维码落地链接里取推荐人标识并落地保存。
   * 支持的参数名：ref / invite（与小程序登录页的 invite 参数保持一致）。
   * 存 localStorage 是为了「用户先逛后注册」时不丢推荐关系。
   */
  capture() {
    try {
      const params = new URLSearchParams(location.search);
      const raw = (params.get('ref') || params.get('invite') || '').trim();
      if (REF_PATTERN.test(raw)) {
        localStorage.setItem(REF_KEY, raw.toLowerCase());
        return raw.toLowerCase();
      }
    } catch (e) { /* 忽略 */ }
    return this.get();
  },
  get() {
    const value = localStorage.getItem(REF_KEY) || '';
    return REF_PATTERN.test(value) ? value : '';
  },
  clear() { localStorage.removeItem(REF_KEY); }
};

/* ============ 支付启动（兼容 APP 桥接） ============ */
function startPay(payData) {
  if (window.APP_BRIDGE && typeof window.APP_BRIDGE.pay === 'function') {
    return window.APP_BRIDGE.pay(payData);
  }
  if (payData.type === 'h5' && payData.h5 && payData.h5.payUrl) {
    location.href = payData.h5.payUrl;
    return;
  }
  if (payData.type === 'miniprogram' && payData.wx) {
    const pkg = encodeURIComponent(payData.wx.payPackage || payData.wx.package || '');
    location.href = 'weixin://dl/business/?appid=' + encodeURIComponent(payData.wx.payAppId) + '&package=' + pkg;
    return;
  }
  alert('当前环境不支持该支付方式');
}

/* ============ 核销台（门店/核销员账号，独立会话） ============ */
const VENUE_TOKEN_KEY = 'venue_token';

function venueApi(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body === 'object') {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const token = localStorage.getItem(VENUE_TOKEN_KEY);
  if (token) headers['Authorization'] = 'Bearer ' + token;
  return fetch(path, { ...options, headers }).then(async res => {
    const data = await res.json().catch(() => ({ code: -1, message: '服务器返回异常' }));
    if (!res.ok || (data && data.code !== 0)) {
      const err = new Error(data.message || '请求失败');
      err.code = data.code;
      throw err;
    }
    return data.data;
  });
}

const VenueAPI = {
  token: () => localStorage.getItem(VENUE_TOKEN_KEY) || '',
  signedIn: () => Boolean(localStorage.getItem(VENUE_TOKEN_KEY)),
  setToken: token => token ? localStorage.setItem(VENUE_TOKEN_KEY, token) : localStorage.removeItem(VENUE_TOKEN_KEY),
  login: async (username, password) => {
    const res = await fetch('/api/venue/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json().catch(() => ({ code: -1, message: '服务器返回异常' }));
    if (!res.ok || (data && data.code !== 0)) {
      const err = new Error(data.message || '登录失败');
      err.code = data.code;
      throw err;
    }
    if (data.data && data.data.token) localStorage.setItem(VENUE_TOKEN_KEY, data.data.token);
    return data.data;
  },
  logout: () => localStorage.removeItem(VENUE_TOKEN_KEY),
  profile: () => venueApi('/api/venue/profile'),
  inspect: code => venueApi('/api/venue/inspect', { method: 'POST', body: { code } }),
  redeem: body => venueApi('/api/venue/redeem', { method: 'POST', body }),
  redemptions: () => venueApi('/api/venue/redemptions?limit=50')
};

/* 公共导出 */
window.API = {
  ShopAPI, MemberAPI, AuthAPI, RefAPI, GroupAPI, VenueAPI, api,
  formatMoney, escapeHtml, getQuery, toAssetUrl,
  renderTabBar, renderProductCard, startPay,
  TAB_BAR
};
