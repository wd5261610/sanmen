import { fail } from './domain.mjs';
import { moduleAbilities, moduleIds, permissionPresets, abilityIndex, accessDenial, normalizeRoutes } from './permission-catalog.mjs';

/**
 * 后台账号角色。
 * - admin：平台管理员，全权，能进总后台、管账号。
 * - merchant：商家管理员，只能进商家后台，数据按绑定店铺隔离。
 * - viewer：只读监控，能看全部数据与导出，任何写请求在服务端一律 403。
 * - supply / finance / ops：岗位预设，新建时一键套上对应的模块勾选，之后可单独增减。
 * - staff：自定义权限，能看哪些模块、哪些能改，完全按账号的 permissions 走。
 *
 * 权限不看角色名，看生效的权限表：admin 全权、viewer 全只读、merchant 按店铺隔离，
 * 其余账号读 identities.permissions（没配就回落到岗位预设）。勾选的是「模块」，
 * 模块到后端接口的映射在 permission-catalog.mjs —— 服务端按它反推白名单，
 * 前端隐藏菜单只是体验层，绕过页面直接调接口照样 403。
 */
export const backofficeRoles = ['admin', 'merchant', 'viewer', 'supply', 'finance', 'ops', 'staff'];
export const backofficeRoleLabels = { admin: '管理员', merchant: '商家管理员', viewer: '只读监控', supply: '供应链中心', finance: '财务', ops: '运营中心', staff: '自定义权限' };
export const isBackofficeRole = role => backofficeRoles.includes(role);
/** 预设岗位：既不是店铺主体，也不是只读监控 */
export const postRoles = ['supply', 'finance', 'ops'];
export const isPostRole = role => postRoles.includes(role);
/** 按勾选表走的角色：三个预设岗位 + 自定义 */
export const grantRoles = ['supply', 'finance', 'ops', 'staff'];
export const isGrantRole = role => grantRoles.includes(role);

/** 角色默认权限：admin 全权、viewer 全只读、预设岗位按 permissionPresets、自定义为空 */
export function defaultGrants(role) {
  if (role === 'admin') return { routes: [...moduleIds], write: [...moduleIds] };
  if (role === 'viewer') return { routes: [...moduleIds], write: [] };
  if (role === 'merchant') return { routes: [...moduleIds], write: [...moduleIds] };
  const preset = permissionPresets[role];
  return preset ? { routes: [...preset.routes], write: [...preset.write] } : { routes: [], write: [] };
}

/** 解析库里的 permissions JSON；坏数据当没配，回落到角色预设而不是直接报错 */
export function parsePermissions(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.routes)) return null;
  const routes = normalizeRoutes(parsed.routes);
  const allowed = new Set(routes);
  const write = normalizeRoutes(parsed.write).filter(id => allowed.has(id));
  return { routes, write };
}

/** 账号实际生效的权限（服务端判定与前端菜单共用这一个口径） */
export function grantsOf(identity) {
  const role = identity?.role || 'viewer';
  if (role === 'admin' || role === 'viewer' || role === 'merchant') return defaultGrants(role);
  // 岗位与自定义账号：优先按账号自己的勾选，没配过才回落到预设
  return parsePermissions(identity?.permissions) || defaultGrants(role);
}

/** 前端按钮用：这个账号在这个模块里能不能改 */
export function canModify(identity, route) {
  const grants = grantsOf(identity);
  return grants.write.includes(route);
}

/**
 * 服务端闸门：访问 /api/admin 时逐条判定。返回 null 放行，字符串为拒绝原因。
 * admin / merchant 不走这里（前者全权，后者按店铺隔离）；
 * viewer 的写请求由 admin() 里的只读判断统一拦，这里只管模块边界。
 */
export function accessDenialFor(identity, ctx) {
  const role = identity?.role;
  if (!isBackofficeRole(role)) return '请登录后台';
  // 管理员全权、商家按店铺隔离、只读监控能看全部 —— 这三类不走模块边界；
  // 只读监控的写请求在 server.mjs 的 admin() 里已被统一拒绝。
  if (role === 'admin' || role === 'merchant' || role === 'viewer') return null;
  return accessDenial(grantsOf(identity), ctx);
}

/** 能改数据的角色：管理员、商家管理员、预设岗位与自定义账号；viewer 一律只读 */
export const canWriteBackoffice = role => role === 'admin' || role === 'merchant' || isGrantRole(role);
/** 只有平台管理员能进总后台；商家与岗位账号的平台请求由 server.mjs 直接 403 */
export const canUsePlatform = role => role === 'admin' || role === 'viewer';
/** 商家后台里需要总后台接口才能工作的板块，对 merchant 隐藏（其余板块都走 /api/admin） */
// 特惠套餐的模板、核销点与对账都是平台级资产（决定合作方结算），商家账号不该看到入口。
// 商家账号不能改平台级配置：抽奖工作台、门店、套餐模板与首屏装修（好物优选 / 易货专区）
const merchantHiddenRoutes = new Set(['groupWorkbench', 'stores', 'packageTemplates', 'packageVenues', 'packageConsole', 'discoverDecor', 'barterDecor']);

export function menuForAccount(menu, identity) {
  const role = identity?.role;
  if (role === 'admin' || role === 'viewer') return menu;
  if (role === 'merchant') {
    return menu
      .map(group => ({ ...group, items: group.items.filter(([id]) => !merchantHiddenRoutes.has(id)) }))
      .filter(group => group.items.length);
  }
  const allow = new Set(grantsOf(identity).routes);
  return menu
    .map(group => ({ ...group, items: group.items.filter(([id]) => allow.has(id)) }))
    .filter(group => group.items.length);
}

/** 权限勾选面板的数据：按菜单分组列出可授权模块，前端直接用，不重复维护一份清单 */
export function permissionCatalog(menu) {
  return menu
    .map(group => ({
      group: group.title,
      items: group.items
        .filter(([id]) => moduleAbilities[id])
        .map(([id, name]) => ({ id, name }))
    }))
    .filter(group => group.items.length);
}


const usernamePattern = /^[a-z][a-z0-9_-]{2,31}$/;
const reservedNames = new Set(['admin', 'fhboss', 'root', 'system']);

function readPassword(input) {
  const password = input?.password;
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) fail('密码需为 8–128 位');
  if (password !== password.trim()) fail('密码首尾不能有空格');
  return password;
}

function readUsername(value) {
  // 不做大小写折叠：账号大小写混用会让「注册的」和「登录时敲的」对不上，
  // 直接要求小写，错了一眼能看出来。
  const username = typeof value === 'string' ? value.trim() : '';
  if (!usernamePattern.test(username)) fail('账号需为 3–32 位、小写字母开头，可含数字、下划线、短横线');
  if (reservedNames.has(username)) fail('该账号名为系统保留，请换一个');
  return username;
}

function assertManager(actor) {
  if (actor?.role !== 'admin') fail('只有管理员可以管理后台账号', 403);
}

/**
 * 新账号权限。不传时默认 viewer（只读），保持原有调用方与脚本不变。
 * 允许直接建 admin 是刻意放开的：局域网内多人协作时，店长/亲属需要能发货、
 * 改价、处理售后，只读账号干不了这些活。责任边界改由「停用即时踢线 +
 * 操作日志记到人」兜底，取代原来「干脆不许建第二个管理员」的做法。
 */
function readRole(value) {
  if (value === undefined || value === null || value === '') return 'viewer';
  if (!isBackofficeRole(value)) fail('账号权限只能是：' + backofficeRoles.map(role => role + '（' + backofficeRoleLabels[role] + '）').join('、'));
  return value;
}

/**
 * 权限勾选：只接受 catalog 里的模块 id，写权限必须是已勾选模块的子集。
 * 传 null/undefined 表示「不自定义」，按角色预设走（新建岗位账号时就是这个路径）。
 */
function readPermissions(value, role) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || !Array.isArray(value.routes)) fail('权限格式不正确：需要 { routes: [...], write: [...] }');
  if (role === 'admin' || role === 'viewer' || role === 'merchant') fail('管理员、只读监控与商家管理员是固定权限，不能单独勾选模块', 409);
  const routes = normalizeRoutes(value.routes);
  const allowed = new Set(routes);
  const write = normalizeRoutes(value.write).filter(id => allowed.has(id));
  return JSON.stringify({ routes, write });
}

/**
 * 店铺绑定：只有商家管理员可以绑定店铺。
 * 绑定后该账号在商家后台只看到这家店的商品、订单、售后与统计；
 * 管理员与只读监控账号 shopId 为空，看到的仍是全平台数据。
 */
function readShopId(store, value, role) {
  const shopId = typeof value === 'string' ? value.trim() : '';
  if (!shopId) {
    if (role === 'merchant') fail('商家管理员必须绑定一个店铺，否则看不到任何数据');
    return '';
  }
  if (role !== 'merchant') fail('只有「商家管理员」可以绑定店铺');
  const shop = store.get('platformShops', shopId);
  if (!shop) fail('绑定的店铺不存在', 404);
  return shopId;
}

/** 账号列表：绝不返回 salt/hash，只给用户名、角色、状态、绑定店铺与权限摘要 */
export function listAdminAccounts(store, actor, menu = []) {
  if (!isBackofficeRole(actor?.role)) fail('请登录后台', 401);
  const rows = store.identities();
  return {
    rows: rows.map(row => {
      const grants = grantsOf(row);
      const fixed = row.role === 'admin' || row.role === 'viewer' || row.role === 'merchant';
      return {
        username: row.username,
        role: row.role,
        roleLabel: backofficeRoleLabels[row.role] || row.role,
        status: row.status,
        statusLabel: row.status === 'disabled' ? '已停用' : '正常',
        shopId: row.shopId || '',
        shopName: row.shopId ? (store.get('platformShops', row.shopId)?.shopname || '店铺已删除') : '',
        // 权限摘要：首页给一眼能看懂的「N 个模块 · 其中 M 个可改」，详情展开再给全量
        permissions: { routes: grants.routes, write: grants.write, fixed },
        permissionLabel: row.role === 'admin' ? '全部模块 · 全部可改'
          : row.role === 'viewer' ? '全部模块 · 只读'
            : row.role === 'merchant' ? '绑定店铺 · 全部模块' + (row.shopId ? '' : '（未绑定，看不到数据）')
              : grants.routes.length + ' 个模块 · ' + grants.write.length + ' 个可改',
        self: row.username === actor.subject,
        primary: row.username === 'admin'
      };
    }),
    shops: store.all('platformShops').map(shop => ({ id: shop.id, name: shop.shopname, status: shop.status })),
    catalog: permissionCatalog(menu),
    // 预设给前端「选岗位一键套上勾选」用；套完可以单点增减，不是天花板
    presets: permissionPresets,
    activeAdmins: rows.filter(row => row.role === 'admin' && row.status === 'normal').length,
    // 账号管理只留给管理员：岗位账号即便能改业务数据，也不能新建/停用账号
    canManage: actor?.role === 'admin'
  };
}

/** 新建后台账号。role 省略时建只读监控；显式传 admin 才是全权管理员。 */
export function createAdminAccount(store, input, actor, menu = []) {
  assertManager(actor);
  const username = readUsername(input?.username);
  if (store.identity(username)) fail('该账号已存在', 409);
  const password = readPassword(input);
  if (password.toLowerCase() === username) fail('密码不能与账号相同');
  const role = readRole(input?.role);
  // 岗位预设是起点：传了 permissions 就按传的存，没传就用预设落库，
  // 这样以后改预设不会莫名其妙改掉已经在岗的人。
  const explicit = readPermissions(input?.permissions, role);
  const preset = role === 'supply' || role === 'finance' || role === 'ops' || role === 'staff' ? (explicit || JSON.stringify(defaultGrants(role))) : '';
  const shopId = readShopId(store, input?.shopId, role);
  const row = store.saveIdentity(username, password, role, 'normal', shopId, preset);
  const shop = shopId ? store.get('platformShops', shopId) : null;
  const grants = grantsOf(row);
  store.audit(actor.subject, '新增后台账号：' + username + '（' + backofficeRoleLabels[role] + (shop ? ' · ' + shop.shopname : '') + '）· 权限 ' + grants.routes.length + ' 模块/' + grants.write.length + ' 可改', 'accounts/' + username);
  return { ...accountPayload(row), catalog: permissionCatalog(menu) };
}

/** 账号返回体：给前端渲染权限矩阵用 */
function accountPayload(row) {
  const grants = grantsOf(row);
  return {
    username: row.username,
    role: row.role,
    roleLabel: backofficeRoleLabels[row.role] || row.role,
    status: row.status,
    shopId: row.shopId || '',
    permissions: { routes: grants.routes, write: grants.write, fixed: row.role === 'admin' || row.role === 'viewer' || row.role === 'merchant' }
  };
}

/** 改某个账号的权限勾选。不影响管理员/只读/商家账号的固定语义。 */
export function setAdminAccountPermissions(store, username, input, actor) {
  assertManager(actor);
  const target = store.identity(username);
  if (!target) fail('账号不存在', 404);
  if (target.role === 'admin' || target.role === 'viewer' || target.role === 'merchant') fail('管理员、只读监控与商家管理员的权限是固定的，不能单独勾选', 409);
  const raw = readPermissions(input, target.role);
  if (!raw) fail('请提交要授予的模块清单');
  const grants = parsePermissions(raw);
  store.transaction(() => {
    store.setIdentityPermissions(target.username, raw);
    store.audit(actor.subject, '调整后台账号权限：' + target.username + ' → ' + grants.routes.length + ' 个模块（' + grants.write.length + ' 个可改）', 'accounts/' + target.username);
  });
  return accountPayload(store.identity(target.username));
}

/** 改绑店铺：把一个商家管理员账号转到另一家店，或解除绑定（转成只读/管理员前必须先解绑）。 */
export function setAdminAccountShop(store, username, input, actor) {
  assertManager(actor);
  const target = store.identity(username);
  if (!target) fail('账号不存在', 404);
  if (target.role !== 'merchant') fail('只有商家管理员可以绑定店铺', 409);
  const shopId = typeof input?.shopId === 'string' ? input.shopId.trim() : '';
  if (shopId && !store.get('platformShops', shopId)) fail('绑定的店铺不存在', 404);
  store.transaction(() => {
    store.setIdentityShop(target.username, shopId);
    // 换店等于换了数据边界，旧会话必须失效，否则手上还握着上一个店铺的权限。
    store.db.prepare('DELETE FROM sessions WHERE subject=?').run(target.username);
    store.audit(actor.subject, '改绑商家账号店铺：' + target.username + ' → ' + (shopId || '未绑定'), 'accounts/' + target.username);
  });
  return { username: target.username, shopId };
}

/** 重设密码：管理员忘记监控账号口令时用。重设后该账号所有登录立即失效。 */
export function resetAdminPassword(store, username, input, actor) {
  assertManager(actor);
  const target = store.identity(username);
  if (!target) fail('账号不存在', 404);
  const password = readPassword(input);
  if (password.toLowerCase() === target.username) fail('密码不能与账号相同');
  store.transaction(() => {
    store.saveIdentity(target.username, password, target.role, target.status);
    store.db.prepare('DELETE FROM sessions WHERE subject=?').run(target.username);
    store.audit(actor.subject, '重设后台账号密码：' + target.username, 'accounts/' + target.username);
  });
  return { username: target.username, reset: true };
}

/** 停用 / 启用。停用会立刻踢掉在线会话；不允许停用自己，也不允许停掉最后一个可用管理员。 */
export function setAdminAccountStatus(store, username, input, actor) {
  assertManager(actor);
  const status = input?.status === 'disabled' ? 'disabled' : input?.status === 'normal' ? 'normal' : null;
  if (!status) fail('账号状态只能是 normal 或 disabled');
  const target = store.identity(username);
  if (!target) fail('账号不存在', 404);
  if (status === 'disabled') {
    if (target.username === actor.subject) fail('不能停用当前登录的账号', 409);
    if (target.role === 'admin' && target.status === 'normal' && store.identities().filter(row => row.role === 'admin' && row.status === 'normal').length <= 1) fail('至少要保留一个可用的管理员账号', 409);
  }
  store.transaction(() => {
    store.setIdentityStatus(target.username, status);
    if (status === 'disabled') store.db.prepare('DELETE FROM sessions WHERE subject=?').run(target.username);
    store.audit(actor.subject, (status === 'disabled' ? '停用' : '启用') + '后台账号：' + target.username, 'accounts/' + target.username);
  });
  return { username: target.username, status };
}
