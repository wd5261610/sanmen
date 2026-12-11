/**
 * 特惠套餐的核销场所与合作方账号。
 *
 * 为什么不能复用 `pickupPoints`：自提点要么是总仓，要么必须绑一家平台门店（`type=store` 强制选
 * `stores` 里的真实门店）。而度假酒店、酒店餐厅、渔船码头是**合作方**，不在平台门店体系里，
 * 也没有商品和库存。所以单开一张 `packageVenues`，只承载「在哪儿核销、能核什么、怎么结算」。
 *
 * 结算口径（2026-11-26 定）：按**核销次数**结算，不按订单金额分成。
 * 场所上配 `settlePriceCents`（每次核销的结算单价），月底拿 `entitlementRedemptions` 的次数 × 单价。
 */
import { randomBytes } from 'node:crypto';
import { fail } from './domain.mjs';
import { venueAllowedKinds, venueTypeLabels, entitlementKinds } from './package-entitlements.mjs';

const clean = (value, label, max = 100) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail('请填写有效' + label);
  return value.trim();
};
const admin = actor => { if (actor?.role !== 'admin') fail('需要平台管理员权限', 403); };

export function packageVenues(store, all = false) {
  return store.all('packageVenues').filter(row => row.source !== 'synthetic' && (all || row.status === 'normal'));
}

export function venueSnapshot(store, id) {
  const row = typeof id === 'string' && store.get('packageVenues', id);
  if (!row || row.status !== 'normal' || row.source === 'synthetic') fail('请选择已启用的核销点', 409);
  return { id: row.id, name: row.name, type: row.type, typeName: venueTypeLabels[row.type] || row.type, address: row.address, phone: row.phone, allowedKinds: venueAllowedKinds(row) };
}

/**
 * 开一个合作方核销账号。
 *
 * 账号只挂一个场所：合作方之间互相看不到对方的数据，也不能在别人场所核销。
 * 密码由平台生成后线下告知，接口不回传明文。
 */
export function createVenueAccount(store, input, actor) {
  admin(actor);
  return store.transaction(() => {
    const venue = store.get('packageVenues', input?.venueId);
    if (!venue || venue.source === 'synthetic') fail('核销点不存在', 404);
    const username = clean(input?.username, '账号', 40);
    if (!/^[a-zA-Z0-9_-]{3,40}$/.test(username)) fail('账号只能使用字母、数字、下划线和横线（3–40 位）');
    if (store.identity(username)) fail('账号已存在，请换一个', 409);
    const password = typeof input?.password === 'string' && input.password.length >= 8 ? input.password : randomBytes(6).toString('hex');
    if (password.length < 8) fail('密码至少 8 位');
    store.saveIdentity(username, password, 'venue', 'normal', '');
    store.setIdentityVenue(username, venue.id);
    store.audit(actor.subject, '开通套餐核销点账号', venue.id + '/' + username);
    // 仅在新建时回传一次初始密码，便于平台线下转交；后续重置走 resetVenuePassword。
    return { username, venueId: venue.id, venueName: venue.name, initialPassword: password };
  });
}

export function resetVenuePassword(store, username, input, actor) {
  admin(actor);
  const identity = store.identity(username);
  if (!identity || identity.role !== 'venue') fail('核销点账号不存在', 404);
  const password = typeof input?.password === 'string' && input.password.length >= 8 ? input.password : randomBytes(6).toString('hex');
  store.saveIdentity(username, password, 'venue', identity.status, '');
  store.setIdentityVenue(username, store.identityVenue(username));
  store.audit(actor.subject, '重置套餐核销点密码', username);
  return { username, initialPassword: password };
}

export function setVenueAccountStatus(store, username, status, actor) {
  admin(actor);
  const identity = store.identity(username);
  if (!identity || identity.role !== 'venue') fail('核销点账号不存在', 404);
  if (!['normal', 'disabled'].includes(status)) fail('账号状态不正确');
  store.setIdentityStatus(username, status);
  store.audit(actor.subject, status === 'normal' ? '启用套餐核销点账号' : '停用套餐核销点账号', username);
  return store.identity(username);
}

/** 后台的场所账号列表：带场所名，不返回任何口令信息 */
export function venueAccounts(store, actor) {
  admin(actor);
  const venueName = id => store.get('packageVenues', id)?.name || '（未绑定核销点）';
  return store.identities().filter(row => row.role === 'venue')
    .map(row => ({ username: row.username, venueId: store.identityVenue(row.username), venueName: venueName(store.identityVenue(row.username)), status: row.status }));
}

/** 删除场所前必须先把账号解绑，否则会出现「账号还在、场所没了」的悬空权限 */
export function assertVenueRemovable(store, id) {
  const bound = store.identities().filter(row => row.role === 'venue' && store.identityVenue(row.username) === id);
  if (bound.length) fail('该核销点还有 ' + bound.length + ' 个账号在用，请先停用这些账号或改绑到其他核销点', 409);
}

/** 场所配置校验：类型、可核范围、结算单价 */
export function validateVenue(input) {
  if (!Object.hasOwn(venueTypeLabels, input?.type)) fail('核销点类型不正确');
  const kinds = String(input?.allowedKinds || '').split(',').map(s => s.trim()).filter(Boolean);
  const unknown = kinds.filter(kind => !Object.hasOwn(entitlementKinds, kind));
  if (unknown.length) fail('可核权益类型不正确：' + unknown.join('、'));
  return true;
}

/** 账号本人可核范围的展示（登录后第一屏用） */
export function venueProfile(store, actor) {
  if (actor?.role !== 'venue') fail('请使用核销点账号登录', 401);
  const identity = store.identity(actor.subject);
  const boundId = store.identityVenue(actor.subject);
  const venue = boundId ? store.get('packageVenues', boundId) : null;
  if (!venue || venue.status !== 'normal') fail('核销点已停用，请联系平台', 403);
  return {
    username: identity.username, venueId: venue.id, name: venue.name,
    type: venue.type, typeName: venueTypeLabels[venue.type] || venue.type,
    address: venue.address, phone: venue.phone,
    allowedKinds: venueAllowedKinds(venue).map(kind => ({ kind, kindName: entitlementKinds[kind] }))
  };
}
