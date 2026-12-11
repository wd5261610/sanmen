import { createCipheriv, createDecipheriv, createHash, createPrivateKey, randomBytes, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { fail } from './domain.mjs';
import { chooseHuifu, huifuDefault, huifuShop, huifuDate, huifuPrepay, queryHuifu, closeHuifu, confirmHuifu, huifuRefundClient } from './huifu.mjs';

const hosts = { test: 'https://openapi-test.tianquetech.com', live: 'https://openapi.tianquetech.com' };
const links = { prepay: '/order/jsapiScan', payment: '/query/tradeQuery', close: '/query/close', refund: '/order/refund', refundQuery: '/query/refundQuery', split: '/query/ledger/launchLedger', splitQuery: '/query/ledger/queryLedgerAccount', reverse: '/query/ledger/ledgerBack' };
const storeKey = 'suixingpay';
export const merchantNoValid = value => /^\d{15}$/.test(value);
export const stableNo = (prefix, input) => prefix + createHash('sha256').update(input).digest('hex').slice(0, 40);
const iso = () => new Date().toISOString();
export function centsOf(value) {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) throw new Error('随行付金额格式错误');
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
}
export function yuanOf(cents) {
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 999999999) fail('随行付金额不合法', 409);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}
export function canonical(data) {
  return Object.keys(data).filter(key => key !== 'sign').sort().map(key => {
    const value = data[key];
    return `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`;
  }).join('&');
}
const algorithm = kind => ({ RSA: 'RSA-SHA1', RSA2: 'RSA-SHA256' })[kind];
export class SxfError extends Error {
  constructor(message) { super(message); this.code = 'UNKNOWN'; }
}
export function createSxf(profile, fetcher = fetch) {
  const endpoint = hosts[profile.environment];
  const signType = profile.signType || 'RSA';
  const verifyType = profile.verifyType || signType;
  if (!endpoint || !algorithm(signType) || !algorithm(verifyType)) throw new SxfError('随行付机构配置无效');
  function valid(packet, flat = false) {
    const type = (flat ? (packet.signType || verifyType) : packet.signType);
    if (type !== verifyType || typeof packet.sign !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(packet.sign)) return false;
    try { return verify(algorithm(type), Buffer.from(canonical(packet)), profile.publicKey, Buffer.from(packet.sign, 'base64')); } catch { return false; }
  }
  async function call(operation, payload) {
    const reqId = randomBytes(16).toString('hex');
    const timestamp = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19).replace(/\D/g, '');
    const packet = { orgId: profile.orgId, reqId, reqData: payload, timestamp, version: '1.0', signType };
    try {
      packet.sign = sign(algorithm(signType), Buffer.from(canonical(packet)), profile.privateKey).toString('base64');
      const response = await fetcher(endpoint + links[operation], { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(packet) });
      if (!response.ok) throw new SxfError('随行付网关暂未确认结果');
      const result = await response.json();
      if (!valid(result) || result.orgId !== profile.orgId || result.reqId !== reqId) throw new SxfError('随行付响应验签或请求编号校验失败');
      if (result.code !== '0000' || result.respData?.bizCode !== '0000') throw new SxfError('随行付未确认受理，请查单或联系支付运营');
      return result.respData;
    } catch (error) {
      if (error instanceof SxfError) throw error;
      throw new SxfError('随行付通信或报文异常，请勿更换单号重复提交');
    }
  }
  return { call, valid };
}
export function profilesFromFile() {
  const file = process.env.FHBOSS_SXF_PROFILES;
  if (!file) return {};
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { fail('随行付机构配置文件不可读', 503); }
}
function masterKey() {
  const value = process.env.FHBOSS_SXF_CONFIG_KEY || '';
  if (!/^[0-9a-fA-F]{64}$/.test(value)) fail('请先由服务器管理员设置随行付密钥保护', 503);
  return Buffer.from(value, 'hex');
}
function encryptKey(privateKey, id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  cipher.setAAD(Buffer.from(id));
  const encrypted = Buffer.concat([cipher.update(privateKey, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString('base64')).join('.');
}
function decryptKey(encrypted, id) {
  const [iv, tag, data] = encrypted.split('.').map(value => Buffer.from(value, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), iv);
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}
function credential(store, id, expected, saved = null) {
  const shared = typeof id === 'string' && /^shared:([a-f0-9]{32}):([a-f0-9]{32})$/.exec(id);
  if (shared) {
    const parentId = 'dashboard:' + shared[1];
    const parent = store.setting(parentId);
    const binding = store.setting('dashboard:' + shared[2]);
    if (!parent || parent.ownerShopId || !binding?.ownerShopId || parent.orgId !== binding.orgId || parent.environment !== binding.environment || parent.mno === binding.mno) fail('请由平台确认商户编号与当前随行付机构的归属', 503);
    const profile = credential(store, parentId, expected ? parent : null);
    const account = { ...profile, mno: binding.mno, ownerShopId: binding.ownerShopId };
    if (!merchantNoValid(account.mno) || (expected && ['orgId', 'mno', 'appId', 'environment', 'ownerShopId'].some(key => (account[key] || '') !== (expected[key] || '')))) fail('交易原收款配置已变更，需恢复原配置', 503);
    return account;
  }
  const fromDashboard = typeof id === 'string' && id.startsWith('dashboard:');
  const book = fromDashboard ? null : profilesFromFile();
  const row = fromDashboard ? saved || store.setting(id) : Object.hasOwn(book, id) ? book[id] : null;
  if (!row || !merchantNoValid(row.mno) || !/^wx[a-f0-9]{16}$/.test(row.appId) || typeof row.orgId !== 'string' || !row.orgId || !hosts[row.environment] || isIP(row.trmIp) !== 4) fail('随行付账户未完成服务端配置', 503);
  if (expected && ['orgId', 'mno', 'appId', 'environment', 'ownerShopId'].some(key => (row[key] || '') !== (expected[key] || ''))) fail('交易原收款配置已变更，需恢复原配置', 503);
  if (row.environment === 'live' && !expected && process.env.FHBOSS_SXF_ALLOW_LIVE !== '1') fail('随行付生产收款未开放', 503);
  if (!isAbsolute(row.publicKeyFile || '') || (!fromDashboard && !isAbsolute(row.privateKeyFile || ''))) fail('请先由服务器管理员配置随行付平台公钥', 503);
  try { return { ...row, privateKey: fromDashboard ? decryptKey(row.encryptedKey, id) : readFileSync(row.privateKeyFile), publicKey: readFileSync(row.publicKeyFile) }; }
  catch { fail('随行付证书不可读', 503); }
}
export function sxfAppId(selection) {
  const appId = selection.trade?.account.appId || selection.profile.appId;
  if (appId !== process.env.FHBOSS_WECHAT_APPID) fail('随行付应用与当前微信小程序不匹配', 503);
  return appId;
}
export function offlinePaymentScope(storeId) {
  const raw = process.env.FHBOSS_SXF_OFFLINE_SHOP_MAP;
  if (!raw) return '';
  try {
    const map = JSON.parse(raw);
    return Object.hasOwn(map, storeId) && typeof map[storeId] === 'string' ? map[storeId] : '';
  } catch { fail('门店收款归属配置无效', 503); }
}
const configKey = scope => scope ? `${storeKey}:shop:${scope}` : `${storeKey}:platform`;
const readConfig = (store, scope) => store.setting(configKey(scope)) || (scope && scope !== 'platform' ? store.setting(`${storeKey}:${scope}`) : null);
const storedProfile = (store, config) => config?.profileId?.startsWith('dashboard:') ? store.setting(config.profileId) : null;
const dashboardId = () => 'dashboard:' + randomBytes(16).toString('hex');
function sharedProfileId(platformConfig, merchantConfig) {
  if (!platformConfig?.profileId?.startsWith('dashboard:')) fail('请平台先配置随行付机构号和私钥', 409);
  return `shared:${platformConfig.profileId.slice(10)}:${merchantConfig.profileId.slice(10)}`;
}
function matchesPlatform(store, current, mno) {
  const binding = storedProfile(store, current);
  const parent = storedProfile(store, readConfig(store, ''));
  return binding?.mno === mno && binding.orgId === parent?.orgId && binding.environment === parent?.environment;
}
export function merchantPaymentSettings(store, scope, input, actor) {
  if (actor?.role !== 'admin') fail('仅平台管理员可管理随行付收款', 403);
  const shop = store.get('platformShops', scope);
  if (!shop || shop.id === 'local-main') fail('请选择入驻店铺', 400);
  if (input !== undefined) {
    if (!['default', 'suixingpay'].includes(input?.mode)) fail('支付模式无效', 400);
    const mno = String(input.mno || '').trim();
    if (input.mode === 'suixingpay' && !merchantNoValid(mno)) fail('请输入 15 位随行付商户编号', 400);
    store.transaction(() => {
      const current = readConfig(store, scope) || { profileId: '' };
      if (input.mode === 'default') {
        store.setting(configKey(scope), { ...current, mode: 'default', pendingMno: '' });
        store.audit(actor.subject, '随行付商家跟随平台', scope);
        return;
      }
      const text = String(input.platformPercent ?? '').trim() || '0';
      if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text) || Number(text) > 100) fail('分给平台的比例请填写 0 到 100，最多两位小数', 400);
      const platform = readConfig(store, '');
      const profile = storedProfile(store, platform);
      if (!profile) fail('请先在总后台支付配置保存随行付机构号、平台商户编号和私钥', 409);
      credential(store, platform.profileId);
      if (profile.mno === mno || store.all('platformShops').some(row => row.id !== scope && storedProfile(store, readConfig(store, row.id))?.mno === mno)) fail('该编号已绑定其他收款账户', 409);
      const profileId = current.shared && matchesPlatform(store, current, mno) ? current.profileId : dashboardId();
      if (profileId !== current.profileId) store.setting(profileId, { ownerShopId: scope, orgId: profile.orgId, environment: profile.environment, mno });
      store.setting(configKey(scope), { mode: 'suixingpay', profileId, shared: true });
      store.setting('suixingpay:split:' + scope, { platform: { receiver: profile.mno, bps: Math.round(Number(text) * 100), days: 30, usePlatformAccount: true } });
      store.audit(actor.subject, '设置随行付独立收款和给平台分账', scope);
    });
  }
  const current = readConfig(store, scope);
  const mno = storedProfile(store, current)?.mno || '';
  return { mode: current?.mode || 'default', mno, platformPercent: (store.setting('suixingpay:split:' + scope)?.platform?.bps || 0) / 100 };
}
function parseInstitutionKey(value) {
  if (value.startsWith('-----BEGIN ')) return createPrivateKey(value.replace(/\\r\\n|\\n/g, '\n'));
  const encoded = value.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid Base64');
  const der = Buffer.from(encoded, 'base64');
  const canonical = der.toString('base64');
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) throw new Error('Invalid Base64');
  for (const type of ['pkcs8', 'pkcs1']) {
    try { return createPrivateKey({ key: der, format: 'der', type }); } catch {}
  }
  throw new Error('Invalid private key');
}
export function paymentSettings(store, scope, input, actor) {
  const current = readConfig(store, scope) || { mode: 'default', profileId: '' };
  if (input !== undefined) {
    if (!['default', 'suixingpay'].includes(input?.mode)) fail('支付模式无效', 400);
    let profileId = current.profileId;
    let saved;
    if (input.mode === 'suixingpay' && ('orgId' in input || 'mno' in input || 'privateKey' in input)) {
      const orgId = String(input.orgId || '').trim();
      const mno = String(input.mno || '').trim();
      const rawKey = String(input.privateKey || '').trim();
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(orgId) || !merchantNoValid(mno)) fail('请填写随行付机构号和 15 位商户号', 400);
      const previous = profileId?.startsWith('dashboard:') && store.setting(profileId);
      if (!rawKey && previous?.orgId === orgId && previous.mno === mno) {
        credential(store, profileId);
      } else if (!rawKey && previous?.orgId === orgId && (previous.ownerShopId || '') === scope) {
        const account = credential(store, profileId);
        if (!scope && store.all('platformShops').some(shop => storedProfile(store, readConfig(store, shop.id))?.mno === mno)) fail('该商户编号已绑定入驻店铺', 409);
        profileId = dashboardId();
        saved = { ...previous, mno, encryptedKey: encryptKey(account.privateKey, profileId) };
        credential(store, profileId, null, saved);
      } else {
        if (!rawKey || rawKey.length > 8192) fail('首次配置或更换机构号时，请填写机构私钥', 400);
        let key;
        try { key = parseInstitutionKey(rawKey); } catch { fail('无法读取机构私钥，请粘贴完整 RSA 私钥（PEM 或 Base64），不要填公钥或签名。', 400); }
        if (key.asymmetricKeyType !== 'rsa') fail('请填写随行付 RSA 机构私钥', 400);
        if (!scope && store.all('platformShops').some(shop => storedProfile(store, readConfig(store, shop.id))?.mno === mno)) fail('该商户编号已绑定入驻店铺', 409);
        profileId = dashboardId();
        const environment = process.env.FHBOSS_SXF_ALLOW_LIVE === '1' ? 'live' : 'test';
        saved = { ownerShopId: scope, orgId, mno, environment, appId: process.env.FHBOSS_WECHAT_APPID, trmIp: process.env.FHBOSS_SXF_TERMINAL_IP, signType: process.env.FHBOSS_SXF_SIGN_TYPE || 'RSA', verifyType: process.env.FHBOSS_SXF_VERIFY_TYPE, publicKeyFile: process.env.FHBOSS_SXF_PUBLIC_KEY_FILE, encryptedKey: encryptKey(key.export({ format: 'pem', type: 'pkcs8' }), profileId) };
        credential(store, profileId, null, saved);
      }
    } else if (input.mode === 'suixingpay') {
      if (input.profileId) profileId = input.profileId;
      if (!profileId) fail('请先填写随行付收款资料', 400);
      if ((credential(store, profileId).ownerShopId || '') !== scope) fail('该收款账户不属于当前店铺', 403);
    }
    store.transaction(() => {
      if (saved) store.setting(profileId, saved);
      store.setting(configKey(scope), { mode: input.mode, profileId });
      store.audit(actor.subject, '更新随行付收款选择', scope || 'platform');
    });
  }
  const config = store.setting(configKey(scope)) || current;
  const direct = config.profileId?.startsWith('dashboard:') && store.setting(config.profileId);
  return { mode: config.mode, scope, orgId: direct?.orgId || '', mno: direct?.mno || '', hasPrivateKey: Boolean(direct), legacyAccount: Boolean(config.profileId && !direct) };
}
export const paymentRecord = (store, outTradeNo) => typeof outTradeNo === 'string' && outTradeNo ? store.get('suixingpayTrades', outTradeNo) : null;
export function chooseSxf(store, order, outTradeNo, scope) {
  const trade = paymentRecord(store, outTradeNo);
  if (trade) return { trade };
  if (order.cashChannel === 'wechat-direct' || order.wechatPrepayId || order.wechatPayment || order.wechatPaySnapshot) return null;
  const own = scope ? readConfig(store, scope) : null;
  const ownHuifu = huifuShop(store, scope);
  if (ownHuifu?.mno) return chooseHuifu(store, scope, ownHuifu);
  const independent = own?.mode === 'suixingpay';
  if (!independent && huifuDefault(store)) return chooseHuifu(store, scope);
  const selected = independent ? own : readConfig(store, '');
  if (selected?.mode !== 'suixingpay') return null;
  const profileId = independent && selected.shared ? sharedProfileId(readConfig(store, ''), selected) : selected.profileId;
  const profile = credential(store, profileId);
  if ((profile.ownerShopId || '') !== (independent ? scope : '')) fail('随行付账户归属校验失败', 503);
  return { profileId, profile, scope };
}
export function freezeSxf(store, selection, order, kind, outTradeNo, amountCents, paymentSnapshot) {
  return store.transaction(() => {
    const old = paymentRecord(store, outTradeNo);
    if (old) {
      if (old.kind !== kind || old.orderId !== order.id || old.amountCents !== amountCents) fail('原支付单已创建，不可更改金额或付款组合', 409);
      if (JSON.stringify(old.paymentSnapshot) === JSON.stringify(paymentSnapshot)) return old;
      // 金额没变、只是券与现金的分摊换了（例：「现金+抵扣券 ¥36」换「消费券+抵扣券 ¥36」）。
      // 渠道那张单只认金额，不必关单重开；关单重开会多一次网关往返，还容易在关单失败时把会员卡死。
      // 真正换了金额的情形由调用方先关旧单、再用新单号下单（see pay-http#supersedeSxfTrade）。
      if (old.state === 'closed') fail('原支付单已关闭，请重新发起支付', 409);
      return store.put('suixingpayTrades', old.id, { ...old, paymentSnapshot, snapshotUpdatedAt: iso() }, old.version);
    }
    const { profileId, profile, scope } = selection;
    if (selection.channel === 'huifu') {
      const splitRule = selection.split && Math.floor(amountCents * selection.split.bps / 10000) > 0 ? selection.split : null;
      return store.put('suixingpayTrades', outTradeNo, { channel: 'huifu', orderId: order.id, kind, outTradeNo, reqDate: huifuDate(), account: profile, amountCents, paymentSnapshot, scope, splitRule, state: 'new', createdAt: iso() });
    }
    const snapshot = Object.fromEntries(['orgId', 'mno', 'appId', 'environment', 'ownerShopId'].map(key => [key, profile[key] || '']));
    const custom = scope && scope !== 'local-main' && store.setting('suixingpay:split:' + scope);
    const configured = profile.ownerShopId && custom?.platform;
    const rule = configured?.bps ? { ...configured, receiver: configured.usePlatformAccount ? storedProfile(store, readConfig(store, ''))?.mno : configured.receiver } : null;
    let splitRule = null;
    if (rule) {
      if (!merchantNoValid(rule.receiver) || rule.receiver === profile.mno || !Number.isInteger(rule.bps) || rule.bps < 1 || rule.bps > 10000 || !Number.isInteger(rule.days) || rule.days < 1 || rule.days > 30) fail('随行付分账设置不正确：请确认比例及双方商户号不同', 503);
      if (rule.receiver !== profile.mno && Math.floor(amountCents * rule.bps / 10000) > 0) splitRule = { receiver: rule.receiver, bps: rule.bps, days: rule.days, automatic: Boolean(custom) };
    }
    return store.put('suixingpayTrades', outTradeNo, { orderId: order.id, kind, outTradeNo, profileId, account: snapshot, amountCents, paymentSnapshot, scope, splitRule, state: 'new', createdAt: iso() });
  });
}
export function tradeClient(store, trade, fetcher) { return createSxf(credential(store, trade.profileId, trade.account), fetcher); }
const notify = (suffix = '') => {
  const candidate = process.env.FHBOSS_SXF_NOTIFY_ORIGIN;
  let url;
  try { url = new URL(candidate); } catch { fail('未设置有效的随行付通知域名', 503); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) fail('随行付通知域名必须为 HTTPS 站点地址', 503);
  return url.origin + '/api/pay/notify/suixingpay' + suffix;
};
const prepayRequests = new WeakMap();
const prepayMinutes = 5;
const prepayTtlMs = prepayMinutes * 60000;
/**
 * 这张支付单的支付参数还能不能直接用（微信支付面板有效期 5 分钟）。
 * 过期后渠道那边多半已自动关单，调用方要换新单号重新下单，不能拿着旧参数硬顶。
 */
export function sxfPayParamsFresh(trade) {
  if (!trade?.payParams) return false;
  const age = Date.now() - Date.parse(trade.prepayStartedAt || trade.prepayAt || '');
  return age >= 0 && age < prepayTtlMs;
}
export async function sxfPrepay(store, trade, description, openid) {
  let active = prepayRequests.get(store);
  if (!active) { active = new Map(); prepayRequests.set(store, active); }
  if (active.has(trade.id)) return active.get(trade.id);
  const request = submitPrepay(store, trade, description, openid);
  active.set(trade.id, request);
  try { return await request; } finally { active.delete(trade.id); }
}
async function submitPrepay(store, trade, description, openid) {
  if (!/^[0-9A-Za-z_]{1,64}$/.test(trade.outTradeNo)) fail('订单编号不符合随行付规范', 409);
  if (trade.state === 'closed') fail('原支付单已关闭，请重新下单', 409);
  if (trade.state === 'paid') fail('订单已支付，请刷新', 409);
  if (trade.payParams) {
    const age = Date.now() - Date.parse(trade.prepayStartedAt || trade.prepayAt);
    if (age >= 0 && age < prepayTtlMs) return trade.payParams;
    let result;
    try { result = await querySxfPayment(store, trade); }
    catch (error) { if (!(error instanceof SxfError)) throw error; fail('原支付状态暂未确认，请稍后刷新，勿重复付款', 409); }
    const latest = paymentRecord(store, trade.id);
    if (latest.state === 'paid' || confirmedSxfPayment(trade, result)) fail('随行付已确认付款，请稍后刷新订单', 409);
    if (['CLOSED', 'CANCELED'].includes(result.tranSts)) {
      if (latest.state !== 'closed') store.put('suixingpayTrades', latest.id, { ...latest, state: 'closed', payParams: null, closedAt: iso() }, latest.version);
      fail('原支付单已关闭，请取消原订单后重新下单', 409);
    }
    if (result.tranSts === 'FAIL') fail('原支付未成功，请取消原订单后重新下单', 409);
    fail('支付凭证已过期，原支付结果尚未确认，请勿重复付款', 409);
  }
  const profile = trade.channel === 'huifu' ? trade.account : credential(store, trade.profileId, trade.account);
  const prepayStartedAt = iso();
  const result = trade.channel === 'huifu' ? await huifuPrepay(trade, description, openid, prepayStartedAt) : await createSxf(profile).call('prepay', { mno: profile.mno, ordNo: trade.outTradeNo, amt: yuanOf(trade.amountCents), payType: 'WECHAT', payWay: '03', subject: description || '商城订单', subAppid: profile.appId, userId: openid, trmIp: profile.trmIp, timeExpire: String(prepayMinutes), notifyUrl: notify(), ledgerAccountFlag: trade.splitRule ? '04' : '01', ...(trade.splitRule ? { ledgerAccountEffectTime: String(trade.splitRule.days) } : {}) });
  if (result.ordNo !== trade.outTradeNo || result.payAppId !== profile.appId || !result.uuid || !result.payPackage?.startsWith('prepay_id=')) throw new SxfError('随行付预下单返回不匹配');
  const payParams = { timeStamp: String(result.payTimeStamp || ''), nonceStr: result.paynonceStr, package: result.payPackage, signType: result.paySignType, paySign: result.paySign };
  if (!/^\d+$/.test(payParams.timeStamp) || !payParams.nonceStr || !payParams.signType || !payParams.paySign) throw new SxfError('随行付小程序支付参数不完整');
  const latest = paymentRecord(store, trade.outTradeNo);
  if (latest.state === 'closed') fail('原支付单已关闭，请重新下单', 409);
  if (latest.state === 'paid') fail('订单已支付，请刷新', 409);
  store.put('suixingpayTrades', latest.id, { ...latest, state: 'prepay', channelId: result.uuid, payParams, prepayStartedAt, prepayAt: iso() }, latest.version);
  return payParams;
}
export async function querySxfPayment(store, trade) {
  if (trade.channel === 'huifu') return queryHuifu(trade);
  const result = await tradeClient(store, trade).call('payment', { mno: trade.account.mno, ordNo: trade.outTradeNo });
  if (result.ordNo !== trade.outTradeNo || (result.mno && result.mno !== trade.account.mno) || (result.uuid && trade.channelId && result.uuid !== trade.channelId)) throw new SxfError('随行付查单交易主体不匹配');
  return result;
}
export async function closeSxfPayment(store, trade, channelId) {
  if (trade.channel === 'huifu') return closeHuifu(trade, stableNo('HC', trade.id));
  const result = await tradeClient(store, trade).call('close', { mno: trade.account.mno, origOrderNo: trade.outTradeNo });
  if ((result.ordNo && result.ordNo !== trade.outTradeNo) || (result.uuid && channelId && result.uuid !== channelId) || (result.mno && result.mno !== trade.account.mno)) throw new SxfError('随行付关单返回交易不匹配');
  return result.tranSts === 'CLOSED';
}
export function confirmedSxfPayment(trade, result) {
  if (result.tranSts !== 'SUCCESS') return null;
  if (!result.uuid || (trade.channelId && trade.channelId !== result.uuid) || result.payType !== 'WECHAT' || result.payWay !== '03' || centsOf(result.oriTranAmt) !== trade.amountCents) throw new SxfError('随行付实收记录与本地快照不符');
  return { ...result, trade_state: 'SUCCESS', transaction_id: result.transactionId || result.uuid, out_trade_no: trade.outTradeNo, amount: { total: trade.amountCents } };
}
export function sxfRefundClient(store, order, fallback, refundCents) {
  const trade = paymentRecord(store, order?.wechatOutTradeNo || order?.id);
  if (!trade) return fallback();
  if (trade.channel === 'huifu') {
    return huifuRefundClient(store, trade, refundCents, { stableNo, money: yuanOf, centsOf, async readSplit() {
      let split = store.get('suixingpaySplits', stableNo('S', trade.id));
      if (split?.state === 'pending') split = await splitSxf(store, trade, 'query');
      if (split?.state === 'pending') fail('汇付分账仍在处理中，确认后再退款', 409);
      return split;
    } });
  }
  const client = tradeClient(store, trade);
  function normalize(result, no, cents, queried = false) {
    const originating = result.origOrderNo || result.origOrdNo;
    if (((queried || result.ordNo) && result.ordNo !== no) || (result.origUuid && trade.channelId && result.origUuid !== trade.channelId) || (originating && originating !== trade.outTradeNo) || (result.mno && result.mno !== trade.account.mno)) throw new SxfError('退款单、机构或原交易不匹配');
    if ((result.payType && result.payType !== 'WECHAT') || (result.payWay && result.payWay !== '05') || (result.totalAmount && centsOf(result.totalAmount) !== trade.amountCents)) throw new SxfError('退款渠道或原订单金额与快照不匹配');
    if (result.tranSts === 'REFUNDSUC') {
      if (!result.uuid || (!result.ordNo && !originating && !result.origUuid) || centsOf(result.refundAmount ?? result.amt) !== cents) throw new SxfError('随行付已退款金额或原交易与快照不一致');
      return { status: 'SUCCESS', outRefundNo: no, refundId: result.uuid, refundCents: cents, channel: 'suixingpay' };
    }
    if (result.tranSts === 'REFUNDFAIL') {
      const request = store.get('suixingpayRefundRequests', no);
      const returnNo = request && stableNo('R', request.outRefundNo);
      const returned = returnNo && store.get('suixingpayReturns', returnNo);
      if (returned?.tradeId === trade.id && returned.state === 'succeeded') {
        return store.transaction(() => {
          const existing = store.get('suixingpayRefundReview', trade.id);
          if (existing) return reviewResult(existing);
          const message = `随行付分账已退回，但原路退款失败，待人工核对。退款单号 ${no}；分账退回单号 ${returnNo}`;
          const review = store.put('suixingpayRefundReview', trade.id, { state: 'manualReview', orderId: trade.orderId, outRefundNo: request.outRefundNo, gatewayRefundNo: no, returnNo, returnedCents: returned.cents, refundCents: cents, message, createdAt: iso() });
          store.audit('system', message, trade.orderId);
          return reviewResult(review);
        });
      }
      return { status: 'CLOSED', outRefundNo: no };
    }
    if (result.tranSts === 'REFUNDING') return { status: 'PROCESSING', outRefundNo: no };
    throw new SxfError('随行付退款状态未确认');
  }
  function reviewResult(review) {
    return { status: 'MANUAL_REVIEW', outRefundNo: review.outRefundNo, message: review.message };
  }
  function refundRequest(gatewayNo, cents) {
    const request = store.get('suixingpayRefundRequests', gatewayNo);
    if (request && (request.tradeId !== trade.id || request.cents !== cents)) throw new SxfError('退款请求已冻结，原订单或金额不可修改');
    return request;
  }
  async function query(gatewayNo, outRefundNo, cents) {
    const review = store.get('suixingpayRefundReview', trade.id);
    if (review?.gatewayRefundNo === gatewayNo) return reviewResult(review);
    const result = await client.call('refundQuery', { mno: trade.account.mno, ordNo: gatewayNo });
    return { ...normalize(result, gatewayNo, cents, true), outRefundNo };
  }
  async function createRefund({ outRefundNo, refundCents: cents }) {
    if (!Number.isSafeInteger(cents) || cents <= 0 || cents > trade.amountCents) throw new SxfError('退款金额超出原交易实收金额');
    const gatewayNo = stableNo('RF', outRefundNo);
    if (!refundRequest(gatewayNo, cents)) {
      const review = store.get('suixingpayRefundReview', trade.id);
      if (review) throw new SxfError(review.message);
      await ensureReturn(store, trade, outRefundNo, cents, client);
    }
    const previous = refundRequest(gatewayNo, cents);
    if (!previous) {
      const review = store.get('suixingpayRefundReview', trade.id);
      if (review) throw new SxfError(review.message);
      const notifyUrl = notify('-refund');
      store.put('suixingpayRefundRequests', gatewayNo, { tradeId: trade.id, outRefundNo, cents, createdAt: iso() });
      return { ...normalize(await client.call('refund', { mno: trade.account.mno, origOrderNo: trade.outTradeNo, ordNo: gatewayNo, amt: yuanOf(cents), notifyUrl }), gatewayNo, cents), outRefundNo };
    }
    return query(gatewayNo, outRefundNo, cents);
  }
  return { enabled: true, channel: 'suixingpay', createRefund, async queryRefund(no) {
    const gatewayNo = stableNo('RF', no);
    if (!refundRequest(gatewayNo, refundCents)) return createRefund({ outRefundNo: no, refundCents });
    return query(gatewayNo, no, refundCents);
  } };
}
function splitDeadline(trade) {
  const started = Date.parse(trade.prepayStartedAt || trade.prepayAt || trade.createdAt);
  const days = trade.splitRule.days;
  if (!Number.isFinite(started) || !Number.isInteger(days) || days < 1 || days > 30) return null;
  const day = 86400000;
  const offset = 8 * 3600000;
  return (Math.floor((started + offset) / day) + days) * day - offset;
}
export async function splitSxf(store, trade, action) {
  if (trade.state !== 'paid' || !trade.splitRule || trade.compensation) fail('该交易不可分账', 409);
  const id = stableNo('S', trade.id);
  let row = store.get('suixingpaySplits', id);
  if (['succeeded', 'failed', 'expired'].includes(row?.state)) return row;
  if (!row) {
    if (action !== 'start') fail('尚无分账申请', 404);
    const refunded = trade.kind === 'mall' && Number(store.order(trade.orderId)?.wechatRefundedCents || 0);
    const pendingAmount = trade.channel === 'huifu' && refunded ? (await queryHuifu(trade)).huifuPendingAmount : trade.huifuPendingAmount;
    if (store.get('suixingpaySplits', id)) return splitSxf(store, trade, 'query');
    const netCents = sxfSplitNetCents(store, trade);
    const cents = Math.floor(netCents * trade.splitRule.bps / 10000);
    if (cents <= 0) fail('订单未完成、存在待核对售后或无可分账实收金额', 409);
    const snapshot = { tradeId: trade.id, receiver: trade.splitRule.receiver, netCents, cents, createdAt: iso() };
    if (trade.channel === 'huifu') {
      const available = centsOf(pendingAmount);
      if (available < cents || available > netCents) fail('汇付待确认金额不足或不符，需核对该笔订单', 409);
      Object.assign(snapshot, { reqDate: huifuDate(), huifuShopCents: available - cents });
    }
    const deadline = splitDeadline(trade);
    if (deadline !== null && Date.now() >= deadline) return store.transaction(() => {
      const expired = store.put('suixingpaySplits', id, { ...snapshot, state: 'expired', deadlineAt: new Date(deadline).toISOString() });
      store.audit('system', '随行付分账有效期已过，未发起渠道分账，需人工核对', trade.orderId);
      return expired;
    });
    row = store.put('suixingpaySplits', id, { ...snapshot, state: 'pending' });
  } else { action = 'query'; }
  const mno = trade.account.mno;
  let state, confirmId;
  if (trade.channel === 'huifu') {
    const outcome = await confirmHuifu(trade, row, action, yuanOf);
    state = outcome.state || outcome;
    confirmId = outcome.confirmId;
  }
  else {
    const client = tradeClient(store, trade);
    const result = action === 'start' ? await client.call('split', { mno, ordNo: trade.outTradeNo, uuid: id, ledgerAccountFlag: '00', ledgerRule: [{ mno: row.receiver, allotValue: yuanOf(row.cents) }] }) : await client.call('splitQuery', { mno, uuid: id });
    state = ledgerResultState(result, { id, mno, ordNo: trade.outTradeNo, receiver: row.receiver, cents: row.cents, type: '07' });
  }
  const latest = store.get('suixingpaySplits', id);
  return latest.state === 'pending' ? store.put('suixingpaySplits', id, { ...latest, state, ...(confirmId ? { confirmId } : {}), updatedAt: iso() }, latest.version) : latest;
}
export function sxfSplitEligible(store, trade) {
  return !!trade.splitRule && Math.floor(sxfSplitNetCents(store, trade) * trade.splitRule.bps / 10000) > 0;
}
function sxfSplitNetCents(store, trade) {
  const order = trade.kind === 'mall' ? store.order(trade.orderId) : store.get('offlineOrders', trade.orderId);
  const completed = trade.kind === 'mall' ? order?.state === 'completed' : order?.status === 'redeemed';
  if (!completed || !Number.isSafeInteger(trade.amountCents) || trade.amountCents <= 0) return 0;
  const refunds = store.all('refunds').filter(item => item.orderId === trade.orderId && (item.status !== 'rejected' || item.outRefundNo));
  if (trade.kind !== 'mall') return !order.wechatRefund && !refunds.length ? trade.amountCents : 0;
  const entries = order.wechatRefunds || [];
  if (!Array.isArray(entries) || entries.length !== refunds.length || (order.wechatRefund && !entries.length)) return 0;
  let refunded = 0;
  const seen = new Set();
  for (const refund of refunds) {
    if (refund.status !== 'approved' || !refund.outRefundNo || seen.has(refund.outRefundNo)) return 0;
    const entry = entries.find(item => item.outRefundNo === refund.outRefundNo);
    const request = store.get('suixingpayRefundRequests', stableNo('RF', refund.outRefundNo));
    if (entry?.status !== 'SUCCESS' || request?.tradeId !== trade.id || request.outRefundNo !== refund.outRefundNo || !Number.isSafeInteger(entry.amountCents) || entry.amountCents <= 0 || request.cents !== entry.amountCents) return 0;
    seen.add(refund.outRefundNo);
    refunded += entry.amountCents;
  }
  return refunded === Number(order.wechatRefundedCents || 0) ? Math.max(0, trade.amountCents - refunded) : 0;
}
function ledgerResultState(result, expected) {
  if ((result.uuid && result.uuid !== expected.id) || (result.mno && result.mno !== expected.mno) || (result.ledgerType && result.ledgerType !== expected.type) || (expected.ordNo && result.ordNo && result.ordNo !== expected.ordNo)) throw new SxfError('随行付分账编号或交易主体不匹配');
  if (result.ledgerStatus === '01') return 'failed';
  if (result.ledgerStatus !== '00') return 'pending';
  if (result.uuid !== expected.id) throw new SxfError('随行付分账成功结果缺少匹配的商户分账单号');
  const details = result.accountInfo;
  if (details != null && details !== '' && (!Array.isArray(details) || details.length !== 1 || details[0]?.mno !== expected.receiver || centsOf(details[0]?.allotValue) !== expected.cents)) throw new SxfError('随行付分账明细的商户或金额不匹配');
  return 'succeeded';
}
async function ensureReturn(store, trade, refundId, cents, client) {
  let split = store.get('suixingpaySplits', stableNo('S', trade.id));
  if (!split || split.state === 'failed' || split.state === 'expired') return;
  if (split.state === 'pending') split = await splitSxf(store, trade, 'query');
  if (split.state === 'failed') return;
  if (split.state !== 'succeeded') throw new SxfError('先查清原分账结果，再发起原路退款');
  const no = stableNo('R', refundId);
  let row = store.get('suixingpayReturns', no);
  if (row && (row.tradeId !== trade.id || (row.refundCents != null && row.refundCents !== cents))) throw new SxfError('分账退回请求已冻结，原订单或退款金额不可修改');
  if (row?.state === 'succeeded') return;
  const total = BigInt(split.netCents ?? trade.amountCents);
  const amount = Number((BigInt(split.cents) * BigInt(cents) + total - 1n) / total);
  if (!amount) return;
  if (row?.state === 'failed') throw new SxfError('分账退回失败，需人工处理');
  const otherReturns = store.all('suixingpayReturns').filter(item => item.tradeId === trade.id && item.id !== no);
  if (otherReturns.some(item => item.state === 'pending')) throw new SxfError('该订单另有分账退回正在处理，请稍后查退款');
  const previously = otherReturns.filter(item => item.state === 'succeeded').reduce((sum, item) => sum + item.cents, 0);
  const remaining = Math.min(amount, split.cents - previously);
  if (!row && remaining <= 0) return;
  const submit = !row;
  if (submit) row = store.put('suixingpayReturns', no, { tradeId: trade.id, state: 'pending', cents: remaining, refundCents: cents, refundId, createdAt: iso() });
  const mno = trade.account.mno;
  if (submit) {
    const accepted = await client.call('reverse', { mno, origUuid: split.id, ledgerRule: [{ mno: split.receiver, allotValue: yuanOf(row.cents) }], uuid: no });
    if ((accepted.uuid && accepted.uuid !== no) || (accepted.mno && accepted.mno !== mno)) throw new SxfError('随行付分账退回编号不匹配');
  }
  const result = await client.call('splitQuery', { mno, uuid: no });
  const state = ledgerResultState(result, { id: no, mno, receiver: split.receiver, cents: row.cents, type: '08' });
  const latest = store.get('suixingpayReturns', no);
  if (latest.state === 'pending') store.put('suixingpayReturns', no, { ...latest, state, updatedAt: iso() }, latest.version);
  if (state !== 'succeeded') throw new SxfError('分账退回尚未确认；未提交原路退款');
}
