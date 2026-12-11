/**
 * 一次性清理：早期原型遗留的「八仙乐」活动资料。
 *
 * 背景（2026-11-22 核对结论）：
 * - `activities` 表从未接入业务：小程序不读它、下单结算与开奖都不用、没有任何代码消费它的数据。
 *   后台「活动管理」菜单已同步隐藏（`backend/schema.mjs`），表结构与后台页面保留。
 * - `platformLotteries` 里的 `SAMPLE-ACTIVITY-001`（八仙乐结构样本）标注「未接入参团与开奖规则」，
 *   同一组的 `SAMPLE-GROUP-001` 与 `SAMPLE-ENTRY-a/b` 只是它的孤儿引用，一并清掉。
 *
 * 幂等：结果写进 `settings` 的 `legacyActivityCleanup20261122` 标记，只跑一次。
 * 想重跑就删掉该标记。商品、订单、会员、券、账户等受保护数据一概不碰。
 */
export const legacyActivityCleanupMarker = 'legacyActivityCleanup20261122';

const legacyRows = [
  ['activities', 'baxian'],
  ['platformLotteries', 'SAMPLE-ACTIVITY-001'],
  ['platformLotteryGroups', 'SAMPLE-GROUP-001'],
  ['platformLotteryEntries', 'SAMPLE-ENTRY-a'],
  ['platformLotteryEntries', 'SAMPLE-ENTRY-b']
];

export function cleanupLegacyActivityData(store) {
  if (store.setting(legacyActivityCleanupMarker)) return { cleaned: false, removed: [] };
  return store.transaction(() => {
    const removed = [];
    for (const [kind, id] of legacyRows) {
      if (!store.get(kind, id)) continue;
      store.db.prepare('DELETE FROM entities WHERE kind=? AND id=?').run(kind, id);
      removed.push(kind + ':' + id);
    }
    store.setting(legacyActivityCleanupMarker, { version: 1, removed, appliedAt: new Date().toISOString() });
    if (removed.length) store.audit('system:cleanup', '清理早期原型遗留的活动资料（八仙乐）', JSON.stringify(removed));
    return { cleaned: true, removed };
  });
}
