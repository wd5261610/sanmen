/**
 * 后台权限目录：一个「菜单模块」到底对应哪些后端能力。
 *
 * 为什么要这张表：权限从「角色固定一套」改成「按账号勾选模块」后，服务端必须能
 * 由勾选结果反推放行清单，否则只能靠前端藏菜单 —— 那等于没设防。
 * 这里把每个模块需要的 API 资源、实体表、设置分区、导出板块列清楚，
 * 账号的权限就是「勾选模块的能力并集」。
 *
 * 一个资源被多个模块声明是正常的（评论管理也要读商品名），判定时按并集：
 * - 读：任一已勾选模块声明了该资源即可
 * - 写：必须有「已勾选且可写」的模块把它列在 resources/kinds 里
 *
 * 因此「只是想读」的依赖必须放 reads，不能塞进 resources —— 否则财务为了看订单详情
 * 声明 orders，就顺手拿到了改单发货的权限。写能力只认 resources/kinds。
 */

/** 模块 → 后端能力。名字与分组来自 schema.mjs 的 menu，这里不重复维护。 */
export const moduleAbilities = {
  dashboard: { resources: ['home', 'stats'] },

  // 交易管理
  orders: { resources: ['orders', 'shipping', 'print', 'pickup', 'supplier'], exports: ['orders'] },
  groupOrders: { kinds: ['groups', 'groupProducts'], reads: ['orders'] },
  reviews: { kinds: ['reviews'], reads: ['products'] },
  refunds: { resources: ['refunds'], kinds: ['refunds'], exports: ['refunds'], reads: ['orders'] },

  // 宝贝管理
  publish: { resources: ['products', 'media', 'upload'], kinds: ['products'], reads: ['categories', 'brands'] },
  products: { resources: ['products', 'media', 'upload'], kinds: ['products'], reads: ['categories', 'brands'] },
  stock: { resources: ['products', 'media', 'upload'], kinds: ['products'] },

  // 类目
  categories: { kinds: ['categories', 'brands'], reads: ['products'] },

  // 店铺管理
  pages: { resources: ['media', 'upload'], kinds: ['pages'] },
  attachments: { resources: ['media', 'upload', 'attachments'], kinds: ['attachments'] },
  // 店铺资料 = settings/shop（店名、简介、logo、营业状态）；平台级店铺表不进 entity 接口
  shop: { settings: ['shop'] },
  // 首屏装修（好物优选 / 易货专区）：平台级展示配置，写的是 settings。<专区>Decor；
  // 还要能传横幅图片/视频，所以带 media + upload。默认不授给任何岗位，需要时单人勾选。
  discoverDecor: { resources: ['media', 'upload'], settings: ['discoverDecor'] },
  barterDecor: { resources: ['media', 'upload'], settings: ['barterDecor'] },

  // 营销与内容
  groupWorkbench: { resources: ['activities'], kinds: ['activities'], reads: ['products'] },
  videos: { resources: ['media', 'upload'], kinds: ['videos'] },
  coupons: { resources: [], kinds: ['coupons'] },
  freight: { resources: [], kinds: ['freight'] },

  // 财务
  ledger: { resources: [], kinds: ['ledger'], exports: ['ledger'] },
  withdrawals: { resources: [], kinds: ['withdrawals'] },

  // 店铺配置：支付、风火递、运费策略、备货延时都在这里，默认谁都不给，可按人单独授权
  config: { resources: [], settings: ['config'] },

  // 小程序管理
  members: { resources: [], kinds: ['members'] },
  stores: { resources: ['stores', 'offline'], kinds: ['stores'] },
  services: { resources: ['services'], kinds: ['services'] },
  announcements: { resources: ['announcements'], kinds: ['announcements'] },
  audit: { resources: ['audit'] },

  // 推广服务
  promotionServiceAgreements: { kinds: ['promotionServiceAgreements'] },
  promotionServiceRecords: { kinds: ['promotionServiceRecords'] },
  referralRewards: { kinds: ['referralRewards', 'referralPlatformRetention'], exports: ['referralRewards', 'referralPlatformRetention'] },
  referralPlatformRetention: { kinds: ['referralPlatformRetention'], exports: ['referralPlatformRetention'] },
  memberRequests: { kinds: ['memberRequests'] },

  // 特惠套餐
  packageTemplates: { resources: ['packages'], kinds: ['packageTemplates'] },
  packageVenues: { resources: ['packages'], kinds: ['packageVenues'] },
  packageConsole: { resources: ['packages'], reads: ['packageTemplates', 'packageVenues'] }
};

/**
 * 岗位预设。新建账号选「供应链中心 / 财务 / 运营中心」时一键套上这套勾选，
 * 之后可以在页面上单独增减 —— 预设只是起点，不是天花板。
 */
export const permissionPresets = {
  supply: {
    routes: ['dashboard', 'orders', 'publish', 'products', 'stock', 'categories', 'freight', 'packageTemplates', 'packageVenues'],
    write: ['dashboard', 'orders', 'publish', 'products', 'stock', 'categories', 'freight', 'packageTemplates', 'packageVenues']
  },
  finance: {
    routes: ['dashboard', 'orders', 'refunds', 'ledger', 'withdrawals', 'referralRewards', 'referralPlatformRetention', 'packageConsole'],
    // 商品订单只读：财务能看金额，发货是供应链/运营的活
    write: ['dashboard', 'refunds', 'withdrawals', 'packageConsole']
  },
  ops: {
    routes: ['dashboard', 'orders', 'groupOrders', 'reviews', 'refunds', 'publish', 'products', 'stock', 'categories', 'pages', 'attachments', 'shop', 'groupWorkbench', 'videos', 'coupons', 'freight', 'packageTemplates', 'packageVenues', 'stores', 'services', 'announcements', 'audit', 'promotionServiceAgreements', 'promotionServiceRecords', 'referralRewards', 'referralPlatformRetention', 'memberRequests'],
    // 操作日志（audit）只读
    write: ['dashboard', 'orders', 'groupOrders', 'reviews', 'refunds', 'publish', 'products', 'stock', 'categories', 'pages', 'attachments', 'shop', 'groupWorkbench', 'videos', 'coupons', 'freight', 'packageTemplates', 'packageVenues', 'stores', 'services', 'announcements', 'promotionServiceAgreements', 'promotionServiceRecords', 'referralRewards', 'referralPlatformRetention', 'memberRequests']
  }
};

/** 所有可授权模块的 id（顺序由 schema.menu 决定） */
export const moduleIds = Object.keys(moduleAbilities);

/** 无论什么岗位都要放行的基础接口：登录态、菜单结构、改自己密码、登出 */
export const alwaysAllowedResources = new Set(['schema', 'me', 'profile']);

/**
 * 反查索引：资源 / 实体表 / 设置分区 / 导出板块 → 声明过它的模块。
 * 只在启动时建一次，请求路径上只做 Map 查找。
 */
export function buildIndex() {
  // 写能力索引（resources/kinds）与只读依赖索引（reads）分开建：
  // 读判定用两者的并集，写判定只看前者，这样「为了显示订单号而读订单」不会变成「能改订单」。
  const resources = new Map();
  const kinds = new Map();
  const readResources = new Map();
  const readKinds = new Map();
  const settings = new Map();
  const exports = new Map();
  const push = (map, key, id) => {
    const list = map.get(key);
    if (list) { if (!list.includes(id)) list.push(id); } else map.set(key, [id]);
  };
  for (const [id, ability] of Object.entries(moduleAbilities)) {
    for (const resource of ability.resources || []) { push(resources, resource, id); push(readResources, resource, id); }
    for (const kind of ability.kinds || []) { push(kinds, kind, id); push(readKinds, kind, id); }
    // reads 里的名字两边都登记：`products` 既是接口资源也是实体表名
    for (const name of ability.reads || []) { push(readResources, name, id); push(readKinds, name, id); }
    for (const key of ability.settings || []) push(settings, key, id);
    for (const kind of ability.exports || []) push(exports, kind, id);
  }
  return { resources, kinds, readResources, readKinds, settings, exports };
}

const index = buildIndex();
export const abilityIndex = index;

/**
 * 判定一次后台请求。grants 是账号实际权限 { routes, write }。
 * 返回 null 放行，返回字符串是给用户看的拒绝原因。
 */
export function accessDenial(grants, { resource, kind, settingKey, exportKind, method }) {
  const routes = Array.isArray(grants?.routes) ? grants.routes : [];
  const writes = Array.isArray(grants?.write) ? grants.write : [];
  const readOnly = String(method).toUpperCase() === 'GET' || String(method).toUpperCase() === 'HEAD';
  const allowed = new Set(routes);
  const writable = new Set(writes);

  // readOwners 含只读依赖，writeOwners 只含真正的写能力
  const judge = (writeOwners, readOwners, label) => {
    const owners = readOnly ? readOwners : (readOwners || writeOwners);
    if (!owners || !owners.some(id => allowed.has(id))) return '当前账号没有「' + label + '」权限';
    if (!readOnly && !(writeOwners || []).some(id => writable.has(id))) return '「' + label + '」是只读权限，不能修改';
    return null;
  };

  // 导出按板块判：导出全部商品等价于读商品，不能成为绕过模块限制的后门
  if (resource === 'export') {
    if (!exportKind) return null;
    return judge(index.exports.get(exportKind), index.exports.get(exportKind), '导出 ' + exportKind);
  }
  if (resource === 'entities') {
    if (!kind) return null;
    return judge(index.kinds.get(kind), index.readKinds.get(kind), kind);
  }
  if (resource === 'settings') {
    if (!settingKey) return null;
    return judge(index.settings.get(settingKey), index.settings.get(settingKey), settingKey + ' 设置');
  }
  if (!resource) return null;
  return judge(index.resources.get(resource), index.readResources.get(resource), resource);
}

/** 只保留 catalog 里存在的模块 id，去重，保持传入顺序 */
export function normalizeRoutes(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const id = String(raw || '').trim();
    if (!moduleAbilities[id] || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
