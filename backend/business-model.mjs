// 经营模式开关：自营（self-operated） / 多商家（marketplace）。
//
// 背景：本项目资金链路分两类，其中只有一类存在「二清」风险——
//   ① 好物优选 / 拼团：现金进平台自己的商户号，商品挂 platformShops，
//      计酬发给**会员**（消费券），不存在向第三方商家划转资金的分账链路。
//   ② 线下门店：消费券部分会形成「平台 → 门店店主」的结算款并可提现，
//      现金部分不代收（cashStatus 恒为 provider_unconfigured / not_needed）。
//
// 二清的判定核心是「平台代收货款后，再把资金结算给第三方商家」。
// 提审阶段先把模式锁成自营：只保留平台主店、关闭门店结算与商家提现，
// 则全部收款都落在平台自有商户号内，无需分账资质；
// 待持牌机构分账通道打通后，再把本开关切到 marketplace 恢复多商家能力。
//
// 本模块不依赖任何其它模块（自带 fail），供 platform-management /
// offline-merchant / review-precheck 共用，避免循环引用。

const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export const platformMainShopId = 'local-main';
export const businessModels = {
  selfOperated: 'self-operated',
  marketplace: 'marketplace'
};
export const businessModelLabels = {
  [businessModels.selfOperated]: '自营（仅平台主店，关闭商家结算）',
  [businessModels.marketplace]: '多商家（需持牌机构分账通道）'
};

const defaultSetting = { model: businessModels.selfOperated, revision: 0, updatedBy: '', updatedAt: '' };

export function businessModelSetting(store) {
  const row = store.setting('businessModel');
  return row && businessModelLabels[row.model] ? row : { ...defaultSetting, ...(row || {}) };
}

export function currentModel(store) {
  return businessModelSetting(store).model;
}

export function isSelfOperated(store) {
  return currentModel(store) === businessModels.selfOperated;
}

export function saveBusinessModel(store, input, actor) {
  if (actor?.role !== 'admin') fail('请登录平台后台', 401);
  const old = businessModelSetting(store);
  if (input.revision !== old.revision) fail('经营模式已更新，请刷新重试', 409);
  const model = input.model;
  if (!businessModelLabels[model]) fail('经营模式不正确');
  if (model === businessModels.marketplace && !input.confirm) fail('切换到多商家模式前请确认已接通持牌机构分账通道', 409);
  return store.transaction(() => {
    const row = { ...old, model, revision: old.revision + 1, updatedBy: actor.subject, updatedAt: new Date().toISOString() };
    store.setting('businessModel', row);
    // 自营模式下新建的店铺一律建成 hidden，切到多商家时必须把「经营中」的商家店铺放出来。
    // 否则运营切完模式会发现商家店铺仍然关门，而 resume 动作只认「已暂停」的申请，
    // 对「经营中但店铺被隐藏」的状态无解，只能改库。
    // 只恢复经营中的商家：已暂停/已退出的店铺保持停用，避免把停业的店误开。
    if (model === businessModels.marketplace) {
      const live = new Set(store.all('merchantApplications').filter(a => a.status === 'active' && a.shopId).map(a => a.shopId));
      for (const shop of store.all('platformShops')) {
        if (shop.id === platformMainShopId || shop.status !== 'hidden' || !live.has(shop.id)) continue;
        store.put('platformShops', shop.id, { ...shop, status: 'normal' });
      }
    }
    store.audit(actor.subject, '设置经营模式：' + businessModelLabels[model], JSON.stringify(row));
    return row;
  });
}

// 自营模式下的店铺约束：只保留平台主店，其余店铺一律停用（不删除，可恢复）。
export function assertShopAllowed(store, row, old) {
  if (!isSelfOperated(store)) return;
  const id = row.id || old?.id;
  // 主店在初始化时已建立，此后任何新建都必然是第三方店铺，一律拒绝。
  if (!id) fail('自营模式下只保留平台主店，不能新增店铺', 409);
  if (id !== platformMainShopId) {
    if (row.status && row.status !== 'hidden') fail('自营模式下只保留平台主店，其他店铺已停用', 409);
    return;
  }
  if (row.status && row.status !== 'normal') fail('平台主店不能停用', 409);
}

// 自营模式下的商品约束：商品必须挂在平台主店。
export function assertProductShop(store, row, old) {
  if (!isSelfOperated(store)) return;
  const shopId = row.shopId !== undefined ? row.shopId : old?.shopId;
  if (shopId && shopId !== platformMainShopId) fail('自营模式下商品必须归属平台主店', 409);
}

/**
 * 商品能否在公开端（游客接口、小程序列表与详情、易货前台）露出。
 *
 * 只校验 shop.status 是不够的：自营模式本身要求「只卖平台主店的货」，但历史数据、
 * 直接改库、切换模式前建立的商家店铺都可能让商家店铺仍是 normal，商品就跟着漏出去。
 * 那等于平台在替第三方卖货（代收货款 + 结算给商家），正是审核与二清认定要堵的链路。
 * 所以公开端一律以经营模式为准：自营 → 只有平台主店的商品可见。
 */
export function publicProductVisible(store, product) {
  if (!product || product.status !== 'normal') return false;
  const shopId = product.shopId || platformMainShopId;
  if (isSelfOperated(store)) return shopId === platformMainShopId;
  return store.get('platformShops', shopId)?.status === 'normal';
}

/**
 * 公开端（小程序 / 游客接口）对外展示的店铺名：**一律用平台主店名**。
 *
 * 2026-12-07 用户口径：切到多商家后，后台允许把商品挂到入驻商家店铺，但小程序端
 * 不出现商家名称 —— 顾客只看「有什么能买」，不需要知道货是哪家店发的。
 * 只在公开端生效：商家后台、平台后台、结算单据读的都是真实店铺名（platformShops），
 * 否则商家会对不上自己的账。
 */
export function publicShopName(store) {
  const main = store.get('platformShops', platformMainShopId);
  return main?.shopname || store.setting('shop')?.shopname || '渔洲易选商城';
}

// 自营模式下的门店结算约束：不允许启用，因为那意味着平台向第三方商家划转资金。
export function assertSettlementAllowed(store, enabled) {
  if (isSelfOperated(store) && enabled) fail('自营模式下不开启门店结算：平台不向第三方商家划转资金', 409);
}

// 供提审预检使用：列出当前违反自营模式的项目（空数组 = 合规）。
export function selfOperatedIssues(store, shops = store.all('platformShops'), settlement = store.setting('offlineSettlement')) {
  if (!isSelfOperated(store)) return [];
  const issues = [];
  const foreign = shops.filter(shop => shop.id !== platformMainShopId && shop.status !== 'hidden');
  if (foreign.length) issues.push('存在启用中的非主店店铺：' + foreign.map(shop => shop.id).join('、'));
  const main = shops.find(shop => shop.id === platformMainShopId);
  if (!main) issues.push('缺少平台主店 ' + platformMainShopId);
  else if (main.status !== 'normal') issues.push('平台主店处于停用状态');
  if (settlement?.enabled) issues.push('门店结算处于启用状态（自营模式下须关闭）');
  return issues;
}
