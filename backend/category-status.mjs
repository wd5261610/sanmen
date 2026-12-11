// 类目状态的合法取值只有 normal / hidden（见 backend/schema.mjs）。
// 早期导入的历史数据里有一批类目被写成 disabled，前台 publicRows 只认 normal，
// 这些类目就会整体消失，表现是分类栏只剩「推荐」。这里一次性把非法取值修回 normal。
const validStatuses = new Set(['normal', 'hidden']);
const marker = 'categoryStatusNormalized20261102';

export function normalizeCategoryStatus(store) {
  if (store.setting(marker)) return { changed: [] };
  return store.transaction(() => {
    const changed = [];
    for (const row of store.all('categories')) {
      if (validStatuses.has(row.status)) continue;
      store.put('categories', row.id, { ...row, status: 'normal' }, row.version);
      changed.push({ id: row.id, name: row.name, scope: row.scope || '', from: row.status ?? null });
    }
    store.setting(marker, { at: new Date().toISOString(), changed: changed.map(row => row.id) });
    return { changed };
  });
}
