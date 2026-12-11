// 特产地区（台州九县市区）—— 用 categories 表 scope='region' 承载，不另建表。
//
// 为什么复用 categories：
//   1. 地区天然具备「名称 / 排序权重 / 启用状态」三个属性，正是类目的属性；
//   2. 后台已有「类目管理」界面，商家自己新增「温州特产」不需要改代码、不用发版；
//   3. 商品只多挂一个 regionId（字符串），不参与任何金额、券比例、结算计算，
//      订单、支付、退款、报表一律不受影响。
//
// 约定：地区类目 id 用拼音小写（sanmen / linhai …），既是地区标识也是前端筛选参数值。
import { checkoutArea } from './consumption-rules.mjs';
//
// 台州九县市区。想加「温州特产」不必改这里：后台「类目管理」新增 scope=特产地区 即可，
// 这份种子只在首次部署（或库里缺这几条）时补齐，商家改过的名字不会被覆盖。
export const seedRegions = [
  { id: 'sanmen', name: '三门特产' },
  { id: 'linhai', name: '临海特产' },
  { id: 'xianju', name: '仙居特产' },
  { id: 'tiantai', name: '天台特产' },
  { id: 'jiaojiang', name: '椒江特产' },
  { id: 'huangyan', name: '黄岩特产' },
  { id: 'luqiao', name: '路桥特产' },
  { id: 'wenling', name: '温岭特产' },
  { id: 'yuhuan', name: '玉环特产' }
];

export const regionScope = 'region';
/** 改造前上架、没填地区的老商品统一归到这里，只执行一次。 */
export const defaultRegionId = 'sanmen';
const migrationKey = 'regionMigration';

const weighOf = index => 1000 - index * 10;

/** 公开可用的地区列表（只含上架状态），顺序由后台排序权重决定。 */
export function listRegions(store) {
  return store.all('categories')
    .filter(row => row.scope === regionScope && row.status === 'normal')
    .sort((a, b) => (b.weigh || 0) - (a.weigh || 0))
    .map(row => ({ id: row.id, name: row.name, weigh: row.weigh || 0 }));
}

/** 后台下拉/列表用的 id → 名称映射（含已停用地区，避免老商品显示成空白）。 */
export function regionOptions(store) {
  const options = { '': '（不归属任何地区）' };
  for (const row of store.all('categories').filter(r => r.scope === regionScope).sort((a, b) => (b.weigh || 0) - (a.weigh || 0))) {
    options[row.id] = row.status === 'normal' ? row.name : row.name + '（已停用）';
  }
  return options;
}

export const regionNameOf = (store, id) => (id ? store.get('categories', id)?.name || id : '');

/**
 * 幂等补齐九个默认地区。
 * 已存在的只修 scope / 状态，权重缺失时才补；名称一律不动（商家可能已经在后台改过）。
 */
export function ensureRegions(store) {
  store.transaction(() => {
    seedRegions.forEach((seed, index) => {
      const existing = store.get('categories', seed.id);
      if (existing) {
        const patch = {};
        if (existing.scope !== regionScope) patch.scope = regionScope;
        if (!existing.status) patch.status = 'normal';
        if (!existing.weigh) patch.weigh = weighOf(index);
        if (Object.keys(patch).length) store.put('categories', seed.id, { ...existing, ...patch }, existing.version);
        return;
      }
      store.put('categories', seed.id, { name: seed.name, scope: regionScope, parentId: '', image: '', weigh: weighOf(index), status: 'normal' });
    });
  });
}

/**
 * 一次性把「改造前就存在的自营专区商品」归到三门特产。
 *
 * 判定口径必须和自营专区列表完全一致（checkoutArea === 'savings'），
 * 否则首页那几个还带着 savings 标签的礼盒也会被误归，虽然它们并不出现在专区里。
 * 用 settings 记标记：迁移只跑一次，之后新建的商品即使不填地区也不会被自动改写。
 * 返回被迁移的商品 id，便于部署日志核对。
 */
export function migrateProductRegions(store) {
  if (store.setting(migrationKey)) return [];
  const moved = [];
  store.transaction(() => {
    for (const row of store.all('products')) {
      if (row.regionId) continue;
      if (checkoutArea(row) !== 'savings') continue;
      store.put('products', row.id, { ...row, regionId: defaultRegionId }, row.version);
      moved.push(row.id);
    }
    store.setting(migrationKey, { at: new Date().toISOString(), defaultRegionId, moved });
  });
  return moved;
}

/** 前端筛选：region 为空 / all 表示「全部地区」。 */
export function filterByRegion(rows, regionId) {
  if (!regionId || regionId === 'all') return rows;
  return rows.filter(row => (row.regionId || '') === regionId);
}
