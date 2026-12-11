// Brand presentation only. Product/transaction snapshots are deliberately excluded.
// 2026-11-21：品牌由上一版“柯渔佬”更名为“渔洲易选”（台州豪货电子科技有限公司主体）。
export const brandName = '渔洲易选';
export const brandLogo = '/assets/brand-yuzhou.png';
export const brandDisplayKinds = ['platformShops', 'platformTenants', 'announcements', 'pages', 'stores'];
const previousBrand = '柯渔佬';
const marker = 'brandDisplayYuzhou20261121';
const fields = {
  platformShops: ['shopname'], platformTenants: ['name'],
  announcements: ['name', 'content'], pages: ['name', 'content', 'description'],
  stores: ['name', 'description', 'bio']
};
// 旧默认标志（含上一版命名）统一指向新标志；用户自行上传的图片不动。
const retiredLogos = new Set([
  '/assets/brand-keyulao.png', '/assets/tab-store-keyulao.png',
  '/assets/store-logo.png', '/assets/login-brand.png', '/assets/detail-store-logo.png', '/assets/share-brand-image.png'
]);

// 后台「品牌管理」名录清理（2026-11-22）：那条「海八鲜」是 2026-10-26 建库种子，从未与商品 brand 文本关联，
// 也不在 brandDisplayKinds 里，所以两次改名后仍以旧名留在后台。入口已隐藏，这里把旧条目一次性对齐当前品牌。
const brandCatalogMarker = 'brandCatalogYuzhou20261122';
const retiredBrandNames = new Set(['海八鲜', '柯渔佬', 'haibaxian']);
const brandCatalogTarget = 'yuzhou';

export function migrateBrandCatalog(store) {
  if (store.setting(brandCatalogMarker)) return { migrated: false, changed: [] };
  return store.transaction(() => {
    const stale = store.all('brands').filter(row => retiredBrandNames.has(row.name) || retiredBrandNames.has(row.id));
    const changed = [];
    if (stale.length) {
      const base = stale[0];
      for (const row of stale) {
        store.db.prepare("DELETE FROM entities WHERE kind='brands' AND id=?").run(row.id);
        changed.push({ kind: 'brands', from: row.id, id: brandCatalogTarget });
      }
      store.db.prepare("DELETE FROM entities WHERE kind='brands' AND id=?").run(brandCatalogTarget);
      store.put('brands', brandCatalogTarget, {
        name: brandName, category: base.category || '', image: brandLogo, status: base.status || 'normal'
      });
    }
    store.setting(brandCatalogMarker, { version: 1, brand: brandName, appliedAt: new Date().toISOString() });
    if (changed.length) store.audit('system:branding', '清理旧品牌名录（海八鲜 → 渔洲易选）', JSON.stringify(changed));
    return { migrated: true, changed };
  });
}

export function migrateBrandDisplay(store) {
  if (store.setting(marker)) return { migrated: false, changed: [] };
  return store.transaction(() => {
    // 商品名、协议原始主体等受保护文案不得被品牌替换波及。
    const protectedNames = [...new Set([
      ...store.all('products').map(p => p.name).filter(n => typeof n === 'string' && n.includes(previousBrand)),
      '台州海八鲜供应链管理有限公司'
    ])].sort((a, b) => b.length - a.length);
    const rename = value => {
      if (typeof value !== 'string' || !value.includes(previousBrand)) return value;
      let result = value;
      protectedNames.forEach((name, i) => { result = result.split(name).join('\uE000' + i + '\uE001'); });
      result = result.replaceAll(previousBrand, brandName);
      protectedNames.forEach((name, i) => { result = result.split('\uE000' + i + '\uE001').join(name); });
      return result;
    };
    const changed = [];
    const shop = store.setting('shop');
    if (shop) {
      const next = { ...shop };
      for (const field of ['shopname', 'bio', 'description', 'keywords']) next[field] = rename(shop[field]);
      if (retiredLogos.has(shop.avatar)) next.avatar = brandLogo;
      if (JSON.stringify(next) !== JSON.stringify(shop)) { store.setting('shop', next); changed.push({ kind: 'settings', id: 'shop' }); }
    }
    for (const kind of brandDisplayKinds) for (const row of store.all(kind)) {
      const next = { ...row };
      for (const field of fields[kind]) if (field in row) next[field] = rename(row[field]);
      for (const field of ['avatar', 'image', 'logo']) if (retiredLogos.has(row[field])) next[field] = brandLogo;
      if (JSON.stringify(next) !== JSON.stringify(row)) { store.put(kind, row.id, next, row.version); changed.push({ kind, id: row.id }); }
    }
    store.setting(marker, { version: 2, brand: brandName, previous: previousBrand, appliedAt: new Date().toISOString() });
    if (changed.length) store.audit('system:branding', '品牌展示更名为渔洲易选（商品与交易保留）', JSON.stringify(changed));
    return { migrated: true, changed };
  });
}
