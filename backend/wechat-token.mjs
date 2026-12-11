/**
 * 微信 access_token 共享缓存。
 *
 * 为什么单独抽一层：微信的 access_token 是**全局唯一**的，同一 AppID 每取一次，
 * 上一次的就会失效（普通模式下有效期取最新一次）。如果「发货信息上报」和
 * 「快递接口」各取各的，两边会互相把对方的 token 顶掉，表现为持续 40001、
 * 两边都发不出去。这里按 appId+secret 做进程内单例，两个模块拿同一个。
 *
 * 约定：
 * 1. 未配置 AppID/AppSecret 时不报错，由调用方自行降级（enabled=false）。
 * 2. 提前 120 秒过期，避免边界失效。
 * 3. 40001/42001 时调用方传 force=true 强刷，本模块只负责取。
 */
const API_ORIGIN = 'https://api.weixin.qq.com';
const providers = new Map();

function createProvider(appId, secret, fetcher) {
  let cache = { value: '', expiresAt: 0 };
  let pending = null;

  const configured = /^wx[a-zA-Z0-9]{16}$/.test(appId) && /^[a-zA-Z0-9]{32}$/.test(secret);

  async function fetchToken() {
    const url = new URL('/cgi-bin/token', API_ORIGIN);
    url.search = new URLSearchParams({ grant_type: 'client_credential', appid: appId, secret }).toString();
    const response = await fetcher(url.toString(), { method: 'GET', signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw Object.assign(new Error('微信授权接口 HTTP ' + response.status), { retryable: true });
    let data;
    try { data = await response.json(); } catch { throw Object.assign(new Error('微信授权接口返回非 JSON'), { retryable: true }); }
    if (data.errcode) throw Object.assign(new Error('获取 access_token 失败（errcode=' + data.errcode + '）'), { errcode: Number(data.errcode), retryable: true });
    if (typeof data.access_token !== 'string' || !data.access_token) throw Object.assign(new Error('微信未返回 access_token'), { retryable: true });
    const ttl = Math.max(120, Number(data.expires_in) || 7200) - 120;
    cache = { value: data.access_token, expiresAt: Date.now() + ttl * 1000 };
    return cache.value;
  }

  return {
    appId,
    configured,
    async get(force = false) {
      if (!configured) throw new Error('未配置小程序 AppID/AppSecret');
      if (!force && cache.value && cache.expiresAt > Date.now()) return cache.value;
      // 并发时只发一次请求，其余等同一个 Promise，避免同时刷新又把彼此顶掉
      if (!pending) pending = fetchToken().finally(() => { pending = null; });
      return pending;
    },
    reset() { cache = { value: '', expiresAt: 0 }; pending = null; },
    status() { return { configured, appId, expiresAt: cache.expiresAt, hasToken: Boolean(cache.value) }; }
  };
}

/** 同 AppID 的调用方共用一份 token；fetcher 只在首次创建时生效（便于测试注入）。 */
export function tokenProviderFor({ appId = '', secret = '' } = {}, fetcher = fetch) {
  const key = appId + '|' + secret;
  if (!providers.has(key)) providers.set(key, createProvider(appId, secret, fetcher));
  return providers.get(key);
}

/** 测试用：清空全部缓存实例 */
export function resetTokenProviders() { providers.clear(); }
