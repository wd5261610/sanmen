/**
 * 易货交易（v3 规格实现）
 *
 * 业务口径（2026-11-29 修订，取代 2026-10-30 的 v3 定稿）：
 *   1. 录入即入驻，不签协议、**不缴保证金、不设券销售额度上限**；商户不再有「招商人」这个角色。
 *      2026-11-29 起彻底删掉保证金与额度这两条规则：不再有押金台账、不再有「额度不足」拦截，
 *      商家能卖多少只取决于库存。`barterDeposits` 老表若有残留数据，代码不再读取。
 *   3. 商家报价 → 后台登记核定价 → 上架。2026-11-29 起改为**线下核价**：
 *      系统不再校验「券标价 ≤ 市场零售价 × N 倍」，价格合理性由平台线下议定后在此登记。
 *   4. 易货区 100% 抵扣券，不支持现金。
 *   5. 成交确认收货后按 **商家 90% / 买家推荐人 5% / 平台 5%** 分账：
 *      推荐人 = **下单会员本人的邀请人**（members.inviterId），不是商户的推荐人；
 *      买家没有邀请人时，那 5% 归平台（平台合计 10%）。
 *      平台所得记入 `barterRewards`（role='platform'），是收入台账而非可花余额。
 *   6. 商品归属**平台自营仓**（商户 selfWarehouse=true）时，商家那 90% 也不进负责人会员账户：
 *      记入 `barterRewards` role='platform_self'，与 5% 平台分成**分科目**留台账，
 *      券仍留在平台侧、体现为总账号余额（不 postAccountExact），负责人会员的可花余额不受影响。
 *
 * 为什么不自建 barterOrders：订单复用 `orders`（paymentPolicy.model =
 * consumption-voucher-wechat-v1 + electronicPercent 100 + purchaseArea 'barter'），
 * 白捡退款 / 售后 / 发货 / 报表一整条既有链路。详见 docs/易货交易实现规格-v3.md。
 */
import { fail, cents } from './domain.mjs';
import { publicProductVisible } from './business-model.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { accountUnits } from './account-amount.mjs';
import { shrinkReportingPlans, restoreReportingPlans, alignReportingPlansToBalance } from './reporting-exchange.mjs';
import { takeBuckets } from './voucher-buckets.mjs';
import { consumptionCashPolicy } from './consumption-rules.mjs';
import { pickupForbidden } from './fulfillment-rules.mjs';
import { fromFreightCents, barterFreightCents } from './freight-zones.mjs';
import { resolveDecor } from './discover-decor.mjs';

export const barterArea = 'barter';
export const merchantsKind = 'barterMerchants';
export const rewardsKind = 'barterRewards';
export const barterRuleKey = 'barter';

/** 商家 90% / 买家推荐人 5% / 平台 5%；无保证金、无券额度上限 */
export const DEFAULT_RULE = Object.freeze({
  model: 'barter-v6',
  enabled: true,
  // 保证金与券销售额度已于 2026-11-29 整体删除，不再作为规则值存在
  // 分成口径 2026-11-29 改：平台从每笔直接抽 5%
  serviceFeeBps: 0,
  merchantBps: 9000,
  referrerBps: 500,
  platformBps: 500,
  // 2026-12-03 新增「上架算力费」：除总仓（自营仓）外，商家每成交一笔，按成交额的这个比例
  // 从**本人算力积分**划给平台总账号（100 元券 → 10 算力积分）。设 0 即关闭。
  accelFeeBps: 1000,
  // priceCapBps 已于 2026-11-29 停用（改线下核价），老库里的残留值不再参与任何计算
  version: 0
});

// pending_deposit / quota_exhausted 已随保证金、额度规则一起废弃，仅保留文案用于兼容历史数据
export const merchantStatusLabels = {
  applying: '待签协议',
  pending_deposit: '待缴保证金',
  active: '经营中',
  suspended: '已暂停',
  quota_exhausted: '额度耗尽',
  exited: '已退出'
};

const iso = time => new Date(time).toISOString();
const yuan = units => (Number(units || 0) / 10000).toFixed(2);
const centsText = value => (Number(value || 0) / 100).toFixed(2);
const unitsToCents = units => Math.round(Number(units || 0) / 100);
/** 会员抵扣券余额（元，四位小数）→ 最小单位整数；脏数据按 0 处理，避免解析抛错中断退款 */
const memberUnits = member => {
  const raw = member?.electronic;
  if (!['string', 'number'].includes(typeof raw) || !/^\d+(\.\d{1,4})?$/.test(String(raw))) return 0;
  return Math.round(Number(raw) * 10000);
};
/** 会员算力积分余额（最小单位）；脏数据按 0 处理，结算不能被一条坏数据卡死 */
const pointsUnits = member => {
  try { return Math.max(0, accountUnits(member?.reportingPoints || 0)); } catch { return 0; }
};

/* ---------------------------------- 规则 ---------------------------------- */

export function barterRule(store) {  return { ...DEFAULT_RULE, ...(store.setting(barterRuleKey) || {}) };
}

export function saveBarterRule(store, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const old = barterRule(store);
    if (Number(input.version) !== Number(old.version)) fail('设置已更新，请刷新后重试', 409);
    const pick = (key, min, max, label) => {
      const value = Number(input[key] === undefined ? old[key] : input[key]);
      if (!Number.isSafeInteger(value) || value < min || value > max) fail(label + '须为 ' + min + '–' + max + ' 的整数', 400);
      return value;
    };
    const serviceFeeBps = pick('serviceFeeBps', 0, 5000, '服务费率（基点）');
    const merchantBps = pick('merchantBps', 0, 10000, '商家分成（基点）');
    const referrerBps = pick('referrerBps', 0, 10000, '推荐人分成（基点）');
    const platformBps = pick('platformBps', 0, 10000, '平台分成（基点）');
    // 上架算力费不参与分成，单独一个比例：0 表示平台不向商家收算力积分
    const accelFeeBps = pick('accelFeeBps', 0, 5000, '上架算力费（基点）');
    // 三方分成必须刚好分完一笔券，多一个基点或少一个基点都会在结算时对不上账
    if (merchantBps + referrerBps + platformBps !== 10000) fail('商家、推荐人、平台分成合计须为 100%', 400);
    // 线下核价：不再有价格上限参数，req 里带了也忽略
    const row = {
      ...old,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : old.enabled,
      serviceFeeBps, merchantBps, referrerBps, platformBps, accelFeeBps,
      // 已删的两条规则与已停用的核价上限，老库残留值一并清掉
      priceCapBps: undefined,
      depositCents: undefined,
      quotaCents: undefined,
      version: Number(old.version) + 1,
      updatedAt: iso(now),
      updatedBy: actor.subject
    };
    store.setting(barterRuleKey, row);
    store.audit(actor.subject, (row.enabled ? '启用' : '暂停') + '易货交易：商家 ' + (row.merchantBps / 100) + '% / 推荐人 ' + (row.referrerBps / 100) + '% / 平台 ' + (row.platformBps / 100) + '%，上架算力费 ' + (row.accelFeeBps / 100) + '%', barterRuleKey);
    return row;
  });
}

/* ------------------------------ 上架算力费（2026-12-03） ----------------------------- */

/** 本单应缴的上架算力费（最小单位＝券 units，与算力积分同标度 1 元 = 10000） */
export function barterAccelFeeUnits(store, totalUnits) {
  const rule = barterRule(store);
  const units = Math.max(0, Math.floor(Number(totalUnits) || 0));
  return Math.floor(units * Number(rule.accelFeeBps || 0) / 10000);
}

/**
 * 上架算力费前置校验：**余额不够就不许成交**（2026-12-03 用户定，取消原「欠缴」口径）。
 *
 * 下单、付款、结算三处都要调，任何一处余额不足都直接 409：
 * 卡在下单最省事（还没扣券），卡在付款次之（还没扣券），卡在结算是兜底
 * （下单后余额被别的订单扣走，或商家中途被清账）。
 * 总仓（自营仓）不收费，直接放行。
 */
export function assertBarterAccelFeeReady(store, merchantId, totalUnits, stage = '下单') {
  const merchantRow = merchantId ? store.get(merchantsKind, merchantId) : null;
  if (!merchantRow || merchantRow.selfWarehouse) return 0;
  const need = barterAccelFeeUnits(store, totalUnits);
  if (!need) return 0;
  const have = pointsUnits(store.get('members', merchantRow.memberId));
  if (have < need) {
    fail('商家算力积分不足，本单无法' + stage + '：本单需 ' + yuan(need) + ' 算力积分，商家当前仅 ' + yuan(have) + '。请联系商家补充后再试', 409);
  }
  return need;
}

/* --------------------------------- 商户实体 -------------------------------- */

export function barterMerchant(store, id) {
  return store.get(merchantsKind, id);
}

/** 会员名下可用商户（在建 доступ） */
export function merchantOfMember(store, memberId) {
  return store.all(merchantsKind).find(row => row.memberId === memberId && !['exited'].includes(row.status)) || null;
}

function memberRow(store, memberId, label) {
  const row = store.get('members', memberId);
  if (!row || row.status !== 'normal' || row.source === 'synthetic') fail(label + '不是有效会员', 400);
  return row;
}

/** S1：后台录入入驻申请（录入即开通，不签协议、不缴保证金） */
export function createBarterMerchant(store, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const name = String(input.name || '').trim();
    if (name.length < 2 || name.length > 60) fail('请填写商家名称（2–60 字）', 400);
    const license = String(input.license || '').trim().slice(0, 60);
    if (license.length < 4) fail('请填写营业执照号 / 统一社会信用代码', 400);
    if (store.all(merchantsKind).some(row => row.license && row.license === license && row.status !== 'exited')) fail('该营业执照已入驻', 409);
    const contact = String(input.contact || '').trim().slice(0, 40);
    const phone = String(input.phone || '').trim().slice(0, 30);
    if (!contact || !phone) fail('请填写联系人与联系电话', 400);
    const owner = memberRow(store, input.memberId, '商家负责人');
    if (store.all(merchantsKind).some(row => row.memberId === owner.id && row.status !== 'exited')) fail('该会员名下已有易货商户', 409);
    const row = store.put(merchantsKind, store.id('bm-'), {
      name, license, contact, phone,
      address: String(input.address || '').trim().slice(0, 200),
      memberId: owner.id, memberName: owner.name || owner.memberId || '',
      agreement: null,
      status: 'active',
      // 平台自营仓：成交后商家那 90% 不进负责人会员账户，记平台自营货款台账
      selfWarehouse: input.selfWarehouse === true || input.selfWarehouse === '1' || input.selfWarehouse === 1,
      note: String(input.note || '').trim().slice(0, 1000),
      createdAt: iso(now),
      activatedAt: iso(now),
      createdBy: actor.subject
    });
    // 2026-11-29 起入驻不签协议、不缴保证金、不设券额度，录入即开通经营，不再写押金台账。
    store.audit(actor.subject, '录入易货商户并直接开通经营：' + name, row.id);
    return merchantView(store, row);
  });
}

/**
 * 商家入驻开通时调用：确保这家商家有一个易货商户档案，返回档案（幂等）。
 *
 * 为什么需要：易货板块只认 `barterMerchants` —— 商家那 90% 是按 `memberId` 入到负责人会员的
 * 抵扣券账户，跟现金分账（merchantSettlements）是完全不同的链路。入驻商家没有这份档案，
 * 商品就挂不进易货专区。同一执照或同一负责人已有非退出商户时直接复用，
 * 不覆盖已有配置（自营仓标记、备注等可能已经设过）。
 */
export function ensureBarterMerchant(store, input, actor = {}, now = Date.now()) {
  const license = String(input.license || '').trim().toUpperCase();
  const memberId = String(input.memberId || '').trim();
  const existing = store.all(merchantsKind).find(row => row.status !== 'exited'
    && ((license && String(row.license || '').trim().toUpperCase() === license) || (memberId && row.memberId === memberId)));
  if (existing) return merchantView(store, existing);
  return createBarterMerchant(store, { ...input, license }, actor, now);
}

/** 《易货销售协议》签署登记：签署完成即进入待缴保证金 */
export function signBarterAgreement(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const row = merchant(store, id, merchantsKind);
    if (!['applying', 'pending_deposit'].includes(row.status)) fail('当前状态不能登记协议签署：' + (merchantStatusLabels[row.status] || row.status), 409);
    const version = String(input.version || 'v1').trim().slice(0, 20);
    const signedNo = String(input.signedNo || '').trim().slice(0, 60);
    if (!signedNo) fail('请填写协议编号，便于合规倒查', 400);
    const saved = store.put(merchantsKind, id, {
      ...row,
      agreement: { version, signedNo, signedAt: iso(now), signedBy: String(input.signedBy || '').trim().slice(0, 40) },
      status: 'pending_deposit',
      agreedAt: iso(now)
    }, row.version);
    store.audit(actor.subject, '登记《易货销售协议》签署：' + row.name + ' ' + signedNo, id);
    return merchantView(store, saved);
  });
}

function merchant(store, id, kind) {
  const row = store.get(kind, id);
  if (!row) fail('易货商户不存在', 404);
  return row;
}

/** 商户状态调整：暂停 / 恢复 / 退出（退出只下架商品，不再涉及保证金退款） */
export function setBarterMerchantStatus(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const row = merchant(store, id, merchantsKind);
    const action = String(input.action || '');
    if (!['suspend', 'resume', 'exit'].includes(action)) fail('请选择暂停、恢复或退出', 400);
    if (action === 'suspend' && row.status !== 'active') fail('只有经营中的商户可以暂停', 409);
    if (action === 'resume' && row.status !== 'suspended') fail('只有已暂停的商户可以恢复', 409);
    if (action === 'exit' && row.status === 'exited') fail('该商户已退出', 409);
    let patch = {};
    // 暂停 / 退出都必须把在售商品收进仓库，恢复经营后由平台逐款重新上架（核价记录保留）。
    if (action === 'suspend') {
      for (const product of barterProducts(store, id)) if (product.status !== 'hidden') store.put('products', product.id, { ...product, status: 'hidden' });
      patch = { status: 'suspended', suspendedAt: iso(now), suspendReason: String(input.reason || '').trim().slice(0, 500) };
    }
    if (action === 'resume') patch = { status: 'active', resumedAt: iso(now), suspendReason: '' };
    if (action === 'exit') {
      // 保证金规则已取消：退出只做下架与状态登记，不再有押金退款这一步
      for (const product of barterProducts(store, id)) store.put('products', product.id, { ...product, status: 'hidden' });
      patch = { status: 'exited', exitedAt: iso(now), exitNote: String(input.reason || '').trim().slice(0, 500) };
    }
    const saved = store.put(merchantsKind, id, { ...row, ...patch }, row.version);
    store.audit(actor.subject, '易货商户' + { suspend: '暂停', resume: '恢复', exit: '退出清算' }[action] + '：' + row.name, id);
    return merchantView(store, saved);
  });
}

/**
 * 标记 / 取消「平台自营仓」。
 * 自营仓的成交款 90% 不发给负责人会员，而是留在平台侧并记 role='platform_self' 台账；
 * 这个标记只影响之后发生的结算，历史订单按当时的台账原样保留。
 */
export function setBarterMerchantWarehouse(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const row = merchant(store, id, merchantsKind);
    const flag = input.selfWarehouse === true || input.selfWarehouse === '1' || input.selfWarehouse === 1;
    if (Boolean(row.selfWarehouse) === flag) return merchantView(store, row);
    const saved = store.put(merchantsKind, id, { ...row, selfWarehouse: flag, warehouseChangedAt: iso(now) }, row.version);
    store.audit(actor.subject, (flag ? '标记为平台自营仓' : '取消平台自营仓标记') + '：' + row.name, id);
    return merchantView(store, saved);
  });
}

/* --------------------------------- 商品核价 -------------------------------- */
export function barterProducts(store, merchantId) {
  return store.all('products').filter(p => p.placement === barterArea && (!merchantId || p.barterMerchantId === merchantId));
}

/**
 * 登记核定价并上架：商家报价 → 平台线下议定 → 后台登记 → 上架。
 * 2026-11-29 起改为**线下核价**，系统不再校验零售价倍数，也不再强制填写市场零售价；
 * 若以后要恢复线上核价，重新设计流程后在这里加回校验，不要复用旧字段。
 */
export function approveBarterProduct(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const product = store.get('products', id);
    if (!product || product.placement !== barterArea) fail('易货商品不存在', 404);
    const row = merchant(store, product.barterMerchantId, merchantsKind);
    if (row.status !== 'active') fail('商户当前不可经营：' + (merchantStatusLabels[row.status] || row.status), 409);
    const proposedYuan = Number(product.proposedPriceYuan === undefined || product.proposedPriceYuan === null || product.proposedPriceYuan === '' ? product.memberPrice : product.proposedPriceYuan);
    if (!Number.isFinite(proposedYuan) || proposedYuan <= 0) fail('请先填写商家报价', 400);
    const approvedYuan = input.approvedPriceYuan === undefined || String(input.approvedPriceYuan).trim() === '' ? proposedYuan : Number(input.approvedPriceYuan);
    if (!Number.isFinite(approvedYuan) || approvedYuan <= 0) fail('核定价须为正数', 400);
    const retailYuan = Number(product.retailPrice || 0);
    const saved = store.put('products', id, {
      ...product,
      memberPrice: approvedYuan,
      price: approvedYuan,
      electronicPercent: 100,
      approvedPriceYuan: approvedYuan,
      proposedPriceYuan: proposedYuan,
      status: 'normal',
      barterApprovedAt: iso(now),
      barterApprovedBy: actor.subject,
      barterRetailYuan: retailYuan || 0
    });
    store.audit(actor.subject, '易货商品登记核定价并上架：' + product.name + '（报价 ' + proposedYuan.toFixed(2) + ' → 核定 ' + approvedYuan.toFixed(2) + ' 元，线下核价）', id);
    return productView(store, saved);
  });
}

/**
 * 上架前置校验（核价门禁）：
 * ① 必须已在中台核价通过；② 归属商户必须处于经营中；③ 券标价必须为正数。
 * 后台「宝贝管理」改状态、中台上/下架、以及 validate 三条路径都走这里，口径一致。
 */
export function assertBarterProductListable(store, product) {
  if (!product.barterApprovedAt) fail('该易货商品尚未核价通过，请先在「易货交易」完成核价再上架', 409);
  if (!product.barterMerchantId) fail('易货商品缺少归属商户，请联系平台处理', 409);
  const row = merchant(store, product.barterMerchantId, merchantsKind);
  if (row.status !== 'active') fail('商户当前不可经营：' + (merchantStatusLabels[row.status] || row.status), 409);
  if (!(Number(product.memberPrice) > 0)) fail('券标价尚未核定，不能上架', 409);
  return true;
}

/** 驳回：退回商家重新报价 */
export function rejectBarterProduct(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const product = store.get('products', id);
    if (!product || product.placement !== barterArea) fail('易货商品不存在', 404);
    const note = String(input.reviewNote || '').trim();
    if (note.length < 2) fail('驳回须填写原因（至少 2 个字）', 400);
    const saved = store.put('products', id, { ...product, status: 'pending', barterRejectNote: note.slice(0, 500), barterRejectedAt: iso(now) });
    store.audit(actor.subject, '易货商品核价驳回：' + product.name + ' — ' + note, id);
    return productView(store, saved);
  });
}

export function setBarterProductStatus(store, id, input, actor) {
  return store.transaction(() => {
    const product = store.get('products', id);
    if (!product || product.placement !== barterArea) fail('易货商品不存在', 404);
    const status = String(input.status || '');
    if (!['normal', 'hidden'].includes(status)) fail('请选择上架或下架', 400);
    // 核价门禁：未核价通过的商品一律不允许上架，避免未经风控的券标价流入交易。
    if (status === 'normal') assertBarterProductListable(store, product);
    const saved = store.put('products', id, { ...product, status });
    store.audit(actor.subject, '易货商品' + (status === 'normal' ? '上架' : '下架') + '：' + product.name, id);
    return productView(store, saved);
  });
}

/* --------------------------------- 下单校验 -------------------------------- */

export const barterPolicy = totalCents => ({ ...consumptionCashPolicy(totalCents, 100), area: barterArea });

export function isBarterProduct(product) {
  return Boolean(product && typeof product === 'object' && product.placement === barterArea);
}

/**
 * 下单前的合规校验（在 createOrder 事务内调用）。
 * ① 商户须在经营中（不再校验保证金与券额度，规则已于 2026-11-29 删除）② 商家本人不能买自己店的货
 *    （2026-11-29 起取消「招商人不能买自己推荐店」：招商人角色已移除，
 *     推荐关系改为买家的邀请人，推荐人买自己推荐的人的商品属于正常消费）
 */
export function assertBarterPurchasable(store, memberId, items, now = Date.now()) {
  const rows = items.map(item => {
    const product = store.get('products', item.productId);
    if (!isBarterProduct(product)) fail('商品不属于易货专区', 409);
    if (!product.barterMerchantId) fail('易货商品缺少归属商户，请联系平台处理', 409);
    return { product, quantity: Number(item.quantity) || 0 };
  });
  const merchantIds = [...new Set(rows.map(r => r.product.barterMerchantId))];
  if (merchantIds.length !== 1) fail('不同易货商家的商品请分别提交订单', 400);
  const merchantRow = merchant(store, merchantIds[0], merchantsKind);
  if (merchantRow.status !== 'active') fail('该易货商家暂不可经营：' + (merchantStatusLabels[merchantRow.status] || merchantRow.status), 409);
  if (merchantRow.memberId === memberId) fail('商家本人不能购买本店商品', 409);
  const totalCents = rows.reduce((n, r) => n + Number(r.product.memberPrice || 0) * 100 * r.quantity, 0);
  // 上架算力费：商家余额不够本单就直接拒绝下单 —— 否则会出现「券付了、单却结算不了」。
  assertBarterAccelFeeReady(store, merchantRow.id, totalCents * 100, '下单');
  // 2026-11-29 起不再校验保证金与券销售额度：商家能卖多少只看库存。
  // 券够不够不在这里拦（下单阶段只看库存），到收银台/付款时按券桶校验，
  // 提示文案由 voucher-buckets 的 debitPlan 统一给出。
  return { merchantId: merchantRow.id, merchantName: merchantRow.name, totalCents };
}

/* ------------------------------ 结算（S2 正向） ----------------------------- */

export const isBarterOrder = order => Boolean(order && order.purchaseArea === barterArea && order.paymentPolicy?.electronicPercent === 100);

/**
 * 确认收货后结算：商家 90% / 买家推荐人 5% / 平台 5%。
 * 推荐人取**下单会员本人的邀请人**（members.inviterId），不是商户的推荐人；
 * 买家没有邀请人（或邀请人已停用）时，那 5% 并入平台。
 * 挂在「订单转 completed」的同一事务上，重复调用由 barterRewards 幂等拦截。
 */
export function settleBarterOrder(store, order, actor, now = Date.now()) {
  if (!isBarterOrder(order)) return [];
  if (store.all(rewardsKind).some(row => row.orderId === order.id)) return [];
  const rule = barterRule(store);
  const merchantId = String(order.items?.[0]?.barterMerchantId || order.barterMerchantId || '');
  const merchantRow = merchantId ? store.get(merchantsKind, merchantId) : null;
  const at = iso(now);
  const totalUnits = Number(order.paymentPolicy?.electronicUnits || order.paymentPolicy?.totalUnits || Number(order.totalCents) * 100);
  const salesCents = unitsToCents(totalUnits);
  if (!Number.isSafeInteger(totalUnits) || totalUnits <= 0) fail('易货订单金额异常，请人工核对：' + order.id, 409);
  // 运费券不进 90/5/5：这笔券要拿去付快递（人民币），分给商家和邀请人等于平台倒贴运费。
  // freightCents 存的是券分（下单时已按 1 元 = 3 券折算），乘 100 换成记账单位。
  const freightUnits = Math.max(0, Math.min(totalUnits, Math.round(Number(order.freightCents || 0) * 100)));
  const goodsUnits = totalUnits - freightUnits;

  const merchantUnits = Math.floor(goodsUnits * rule.merchantBps / 10000);
  const feeCents = Math.floor(salesCents * rule.serviceFeeBps / 10000);
  // 推荐人 = 买家本人的邀请人。自己邀请自己、邀请人非正常状态都不发。
  const buyer = order.memberId ? store.get('members', order.memberId) : null;
  const inviterId = buyer?.inviterId && buyer.inviterId !== buyer.id ? buyer.inviterId : '';
  const inviter = inviterId ? store.get('members', inviterId) : null;
  const referrerRow = inviter && inviter.status === 'normal' ? inviter : null;
  const referrerUnits = referrerRow ? Math.floor(goodsUnits * rule.referrerBps / 10000) : 0;
  // 平台拿余数：有推荐人时 5%，没有时 10%，同时保证三方相加恰好等于订单额，不因取整丢分
  const platformUnits = totalUnits - merchantUnits - referrerUnits;
  const rows = [];
  // 平台自营仓：商家那 90% 也不给负责人会员 —— 券留在平台侧，只记 role='platform_self' 台账。
  // 这样「会员余额 + 公司余额 = 0」的恒等式依然成立（付款时公司已经收进全额），
  // 负责人会员的可花余额不会因为自营仓卖货而虚增，也不会被误当成个人收入。
  const selfWarehouse = Boolean(merchantRow?.selfWarehouse);

  // 2026-12-03：除总仓（自营仓）外的商家，按成交额从**本人算力积分**支付上架费，
  // 平台总账号同额进账（postAccountExact 自带镜像，「总账号 + Σ会员 = 0」不会被打破）。
  // 余额不足**直接失败**（用户定：余额不够就卡单，不许欠着）。下单/付款已拦，这里是最后一道兜底。
  const accelFeeWanted = merchantRow && !selfWarehouse ? barterAccelFeeUnits(store, totalUnits) : 0;
  let accelFeeUnits = 0, accelPlans = [];
  if (accelFeeWanted > 0) {
    const have = pointsUnits(store.get('members', merchantRow.memberId));
    if (have < accelFeeWanted) {
      fail('商家算力积分不足，本单无法结算：本单需 ' + yuan(accelFeeWanted) + '，商家当前仅 ' + yuan(have) + '。请商家充值后重试', 409);
    }
    accelFeeUnits = accelFeeWanted;
    // 扣分与缩计划必须同时发生：只扣余额不缩计划，释放任务会按原额继续放，把余额放成负数。
    // 缩计划从**最新的单**开始（老单先发满）；缩完再与余额对齐一次，双重保证「释放完 = 0」。
    accelPlans = shrinkReportingPlans(store, merchantRow.memberId, accelFeeUnits, { now, reason: '易货专区上架算力费', prefer: 'newest' }).plans;
    postAccountExact(store, merchantRow.memberId, 'currency_bdjf', -accelFeeUnits, 'barter_accel_fee', order.id,
      '易货专区上架费：成交 ' + yuan(totalUnits) + ' 元券 × ' + (Number(rule.accelFeeBps) / 100) + '% 从算力积分扣减', { subject: actor.subject, postingAt: at });
    alignReportingPlansToBalance(store, merchantRow.memberId, { reason: '易货上架算力费扣减后与余额对齐', now });
  }

  if (merchantRow) {
    const amountYuan = yuan(merchantUnits);
    if (selfWarehouse) {
      rows.push(store.put(rewardsKind, store.id('br-'), {
        orderId: order.id, merchantId: merchantRow.id, merchantName: merchantRow.name,
        memberId: '', memberName: '平台自营仓',
        role: 'platform_self', bps: rule.merchantBps, units: merchantUnits, amountYuan,
        accelFeeUnits: 0,
        reversedUnits: 0, debtUnits: 0, status: 'issued', createdAt: at, settledBy: actor.subject
      }));
    } else {
      postAccountExact(store, merchantRow.memberId, 'currency_cny', merchantUnits, 'barter_merchant_income', order.id, '易货成交分账 ' + rule.merchantBps / 100 + '%：' + merchantRow.name, { subject: actor.subject, postingAt: at });
      rows.push(store.put(rewardsKind, store.id('br-'), {
        orderId: order.id, merchantId: merchantRow.id, merchantName: merchantRow.name,
        memberId: merchantRow.memberId, memberName: merchantRow.memberName || '',
        role: 'merchant', bps: rule.merchantBps, units: merchantUnits, amountYuan,
        accelFeeUnits, accelPlans,
        reversedUnits: 0, debtUnits: 0, status: 'issued', createdAt: at, settledBy: actor.subject
      }));
    }
  }

  if (merchantRow && referrerRow && referrerUnits > 0) {
    postAccountExact(store, referrerRow.id, 'currency_cny', referrerUnits, 'barter_referrer_income', order.id, '易货推荐奖励 ' + rule.referrerBps / 100 + '%：' + merchantRow.name, { subject: actor.subject, postingAt: at });
    rows.push(store.put(rewardsKind, store.id('br-'), {
      orderId: order.id, merchantId: merchantRow.id, merchantName: merchantRow.name,
      memberId: referrerRow.id, memberName: referrerRow.name || referrerRow.memberId || '',
      role: 'referrer', bps: rule.referrerBps, units: referrerUnits, amountYuan: yuan(referrerUnits),
      reversedUnits: 0, debtUnits: 0, status: 'issued', createdAt: at, settledBy: actor.subject
    }));
  }

  // 平台分成：只记台账，不进任何会员账户（会员余额 + 公司余额 = 0 的对账恒等式不能被打破）
  if (merchantRow && platformUnits > 0) {
    rows.push(store.put(rewardsKind, store.id('br-'), {
      orderId: order.id, merchantId: merchantRow.id, merchantName: merchantRow.name,
      memberId: '', memberName: '平台',
      role: 'platform', bps: Math.round(platformUnits / totalUnits * 10000), units: platformUnits, amountYuan: yuan(platformUnits),
      reversedUnits: 0, debtUnits: 0, status: 'issued', createdAt: at, settledBy: actor.subject
    }));
  }

  store.audit(actor.subject, '易货订单结算：' + order.id + ' 商家 ' + yuan(merchantUnits) + ' / 推荐人 ' + yuan(referrerUnits) + ' / 平台 ' + yuan(platformUnits) + ' 元券'
    + (accelFeeUnits > 0 ? '，上架算力费 ' + yuan(accelFeeUnits) + ' 已扣' : '')
    + (feeCents > 0 ? '，服务费 ' + centsText(feeCents) + ' 元' : ''), order.id);
  return rows;
}

/* ------------------------------ 退款（S3 逆向） ----------------------------- */

/**
 * 退款四联动回冲：消费者券由既有 consumption refund 链路处理，这里处理
 * 商家 90%、推荐人 5%、平台 5% 三者的回退。
 * 原则：**消费者退款不被上游余额卡住** —— 追不回的券转为对商家的应收挂账（debtUnits），线下另行追缴。
 */
export function reverseBarterRewards(store, orderId, actor, now = Date.now()) {
  const at = iso(now);
  const reversed = [];
  for (const row of store.all(rewardsKind).filter(r => r.orderId === orderId && r.status !== 'reversed')) {
    const outstanding = Number(row.units || 0) - Number(row.reversedUnits || 0);
    // 平台分成与平台自营货款都没有会员账户，退款时整笔冲销，不走「余额够不够」那套
    const isPlatform = ['platform', 'platform_self'].includes(row.role);
    const availableUnits = isPlatform ? outstanding : memberUnits(store.get('members', row.memberId));
    const take = Math.max(0, Math.min(outstanding, availableUnits));
    if (take > 0 && !isPlatform) {
      // 冲回时两桶都要还：先扣易货专用桶、再扣通用桶，否则分账时 50/50 拆过的那笔只扣一半会扣不动
      const plan = takeBuckets(store.get('members', row.memberId), take);
      postAccountExact(store, row.memberId, 'currency_cny', -take, 'barter_reverse', orderId, '易货订单退款，' + (row.role === 'merchant' ? '商家分账' : '推荐奖励') + '冲回', { subject: actor.subject, postingAt: at }, orderId, { buckets: plan });
    }
    const debtUnits = outstanding - take;
    // 上架算力费随成交撤销一起退回：券退款要怕余额不够，算力积分是加回去，不存在扣不动。
    // 缩掉的释放计划也一并还回，否则商家拿回的是「永不释放」的积分。
    const feeRefund = row.role === 'merchant'
      ? Math.max(0, Number(row.accelFeeUnits || 0) - Number(row.accelFeeRefundedUnits || 0))
      : 0;
    if (feeRefund > 0) {
      restoreReportingPlans(store, row.memberId, row.accelPlans || [], { reason: '易货订单退款' });
      postAccountExact(store, row.memberId, 'currency_bdjf', feeRefund, 'barter_accel_fee_refund', orderId,
        '易货订单退款，上架算力费退回', { subject: actor.subject, postingAt: at });
    }
    store.put(rewardsKind, row.id, {
      ...row,
      status: take >= outstanding ? 'reversed' : 'partial',
      reversedUnits: Number(row.reversedUnits || 0) + take,
      debtUnits: Number(row.debtUnits || 0) + debtUnits,
      ...(feeRefund > 0 ? { accelFeeRefundedUnits: Number(row.accelFeeRefundedUnits || 0) + feeRefund } : {}),
      reversedAt: at
    }, row.version);
    if (debtUnits > 0) {
      store.audit(actor.subject, '易货退款追缴挂账：' + (row.memberName || row.memberId) + ' 尚有 ' + yuan(debtUnits) + ' 元券未追回，已挂账待追缴', row.id);
    }
    reversed.push(row.id);
  }
  // 保证金与券额度规则已删除：退款只回冲分成券，不再还原额度
  if (reversed.length) store.audit(actor.subject, '易货订单退款回冲：' + orderId, orderId);
  return reversed;
}

/** 追不回的券：把挂账标记为已核销（保证金已取消，这里只留痕迹，不再抵扣押金） */
export function writeOffBarterDebt(store, id, input, actor, now = Date.now()) {
  return store.transaction(() => {
    const row = merchant(store, id, rewardsKind);
    const outstanding = Number(row.units || 0) - Number(row.reversedUnits || 0);
    if (outstanding <= 0) fail('该笔奖励已无追缴余额', 409);
    const approvedKnock = Number(input.units === undefined ? outstanding : input.units);
    if (!Number.isSafeInteger(approvedKnock) || approvedKnock <= 0 || approvedKnock > outstanding) fail('核销金额超出待追缴余额', 400);
    const saved = store.put(rewardsKind, id, { ...row, reversedUnits: Number(row.reversedUnits || 0) + approvedKnock, status: 'reversed', writtenOffAt: iso(now), writtenOffBy: actor.subject }, row.version);
    store.audit(actor.subject, '易货追缴挂账核销：' + (row.memberName || row.memberId) + ' ' + yuan(approvedKnock) + ' 元', id);
    return saved;
  });
}

/* --------------------------------- 视图输出 -------------------------------- */

function productView(store, product) {
  const row = product.barterMerchantId ? store.get(merchantsKind, product.barterMerchantId) : null;
  const proposed = Number(product.proposedPriceYuan === undefined || product.proposedPriceYuan === '' ? product.memberPrice : product.proposedPriceYuan) || 0;
  const retail = Number(product.retailPrice || 0);
  return {
    id: product.id, name: product.name, image: product.image || '', status: product.status,
    merchantId: product.barterMerchantId || '', merchantName: row?.name || '（未关联商户）',
    selfWarehouse: Boolean(row?.selfWarehouse),
    stock: product.stock || 0,
    proposedPriceYuan: proposed.toFixed(2),
    approvedPriceYuan: Number(product.approvedPriceYuan || product.memberPrice || 0).toFixed(2),
    retailPriceYuan: retail.toFixed(2),
    reviewNote: product.barterRejectNote || '',
    approvedAt: product.barterApprovedAt || '',
    pendingReview: Boolean(!product.barterApprovedAt) || product.status === 'pending'
  };
}

function merchantView(store, row) {
  return {
    id: row.id, name: row.name, license: row.license || '', contact: row.contact || '', phone: row.phone || '',
    address: row.address || '',
    memberId: row.memberId || '', memberName: row.memberName || '',
    agreement: row.agreement || null,
    status: row.status, statusLabel: merchantStatusLabels[row.status] || row.status,
    createdAt: row.createdAt || '', activatedAt: row.activatedAt || '', exitedAt: row.exitedAt || '',
    selfWarehouse: Boolean(row.selfWarehouse),
    note: row.note || '',
    // 保证金与券额度规则已删除，视图不再输出 quota / deposits
    productCount: barterProducts(store, row.id).length
  };
}

/* ------------------------------ 商户账本 ------------------------------ */

/**
 * 商户账本：把「卖了多少货 / 收到多少券 / 手上还剩多少」算成一张对得上的表。
 *
 * 三个口径必须分清，否则数字对不上账：
 *   1. 销售额：只算 state=completed 的订单（确认收货才结算），金额取订单券额含运费；
 *   2. 已入账券：barterRewards 里 role=merchant 的 90% 分成，推荐人 5% 与平台 5% 都不算总仓的钱；
 *   3. 券余额：负责人会员账户上的抵扣券总额 —— 这个数可能混进非易货来源（平台赠券），
 *      所以另外给出「易货净得」，两者差额才是「花掉的券」。余额比净得还多时说明有外部券进账，
 *      此时不出「已花掉」这个数，避免算出负数让人误读。
 */
const ORDER_IN_FLIGHT = ['shipping', 'receiving', 'commenting'];

export function barterMerchantAccount(store, merchantId) {
  const merchant = store.get(merchantsKind, merchantId);
  if (!merchant) fail('易货商户不存在', 404);
  const view = merchantView(store, merchant);
  const rule = barterRule(store);
  const member = store.get('members', merchant.memberId) || {};

  const barterOrders = store.orders().filter(order =>
    order.paymentPolicy?.electronicPercent === 100 &&
    (order.items || []).some(item => item.barterMerchantId === merchant.id)
  );

  // 一单可能混装多个商户的易货商品（购物车允许）。
  // 混装时按「本商户小计 ÷ 易货小计」分摊整单券额与退款，否则两家账本会把同一单算成两倍销售额。
  const shareOf = order => {
    const lines = (order.items || []).filter(item => item.barterMerchantId);
    const all = lines.reduce((n, item) => n + Number(item.subtotalCents || 0), 0);
    if (!all) return 1;
    const mine = lines.filter(item => item.barterMerchantId === merchant.id).reduce((n, item) => n + Number(item.subtotalCents || 0), 0);
    return mine / all;
  };
  const unitsOf = order => {
    const raw = Number(order.paymentPolicy?.electronicUnits || order.paymentPolicy?.totalUnits || Number(order.totalCents || 0) * 100) || 0;
    return Math.floor(raw * shareOf(order));
  };

  // 退款后订单 state 会变成 refunded，如果只认 completed，这笔成交就从账本里凭空消失了，
  // 总仓会以为「没卖过」。所以成交口径是「已完成 + 已退款」，再单独扣掉退款额。
  const settled = barterOrders.filter(o => ['completed', 'refunded'].includes(o.state));
  const inFlight = barterOrders.filter(o => ORDER_IN_FLIGHT.includes(o.state));

  const grossCents = settled.reduce((n, o) => n + unitsToCents(unitsOf(o)), 0);
  const refundCents = settled.reduce((n, o) => n + Math.round(Number(o.refundedCents || 0) * shareOf(o)), 0);
  const netCents = Math.max(0, grossCents - refundCents);

  // 商品维度：按成交时快照聚合，不读商品现价 —— 改价不能改写历史
  const productMap = new Map();
  for (const order of settled) {
    for (const item of order.items || []) {
      if (item.barterMerchantId !== merchant.id) continue;
      const key = item.productId || item.name || 'unknown';
      const row = productMap.get(key) || { productId: item.productId || '', name: item.name || '（已删除商品）', quantity: 0, amountCents: 0, orderCount: 0 };
      row.quantity += Number(item.quantity || 0);
      row.amountCents += Number(item.subtotalCents || 0);
      row.orderCount += 1;
      productMap.set(key, row);
    }
  }
  const products = [...productMap.values()].sort((a, b) => b.amountCents - a.amountCents);

  const rewards = store.all(rewardsKind).filter(r => r.merchantId === merchant.id);
  // 自营仓的 90% 记 role='platform_self'，普通商户记 role='merchant'；
  // 两种口径不会同时产生，按商户当前标记取其一，账本才对得上。
  const selfWarehouse = Boolean(merchant.selfWarehouse);
  const mine = rewards.filter(r => r.role === (selfWarehouse ? 'platform_self' : 'merchant'));
  const issuedUnits = mine.reduce((n, r) => n + Number(r.units || 0), 0);
  const reversedUnits = mine.reduce((n, r) => n + Number(r.reversedUnits || 0), 0);
  const debtUnits = mine.reduce((n, r) => n + Number(r.debtUnits || 0), 0);
  // 上架算力费：已扣（扣掉退款退回的部分），单独统计，不和券混在一起
  const accelFeeUnits = mine.reduce((n, r) => n + Math.max(0, Number(r.accelFeeUnits || 0) - Number(r.accelFeeRefundedUnits || 0)), 0);
  const netUnits = Math.max(0, issuedUnits - reversedUnits);
  const referrerUnits = rewards.filter(r => r.role === 'referrer').reduce((n, r) => n + Number(r.units || 0), 0);
  const platformUnits = rewards.filter(r => r.role === 'platform').reduce((n, r) => n + Number(r.units || 0) - Number(r.reversedUnits || 0), 0);
  const balanceYuan = Number(member.electronic || 0);
  const netYuan = Number(yuan(netUnits));
  const spentYuan = netYuan >= balanceYuan ? Number((netYuan - balanceYuan).toFixed(2)) : 0;
  const externalVoucher = balanceYuan > netYuan;

  // 券流水：只取这个会员的易货类记账，付款/退款混在一起按时间倒序。
  // 上架算力费记的是 currency_bdjf（算力积分），余额口径与券不同，不能混进这张券流水表。
  const entries = store.all('platformCurrencyLogs')
    .filter(log => log.user_id === merchant.memberId && /barter/i.test(String(log.type || '')) && log.currency !== 'currency_bdjf')
    .sort((a, b) => String(b.postedAt || '').localeCompare(String(a.postedAt || '')))
    .slice(0, 50)
    .map(log => ({
      id: log.id, type: log.type,
      moneyYuan: Number(log.money || 0).toFixed(2),
      beforeYuan: Number(log.before || 0).toFixed(2),
      afterYuan: Number(log.after || 0).toFixed(2),
      memo: log.memo || '',
      postedAt: log.postedAt || ''
    }));

  // 算力积分流水：上架费扣减/退回走 currency_bdjf，余额口径与券完全不同，单独一张表。
  // 「券余额没动、算力积分少了 10」这件事必须能在账本上直接看见，否则运营对不上账。
  const pointsEntries = store.all('platformCurrencyLogs')
    .filter(log => log.user_id === merchant.memberId && log.currency === 'currency_bdjf' && /barter/i.test(String(log.type || '')))
    .sort((a, b) => String(b.postedAt || '').localeCompare(String(a.postedAt || '')))
    .slice(0, 50)
    .map(log => ({
      id: log.id, type: log.type,
      moneyYuan: Number(log.money || 0).toFixed(2),
      beforeYuan: Number(log.before || 0).toFixed(2),
      afterYuan: Number(log.after || 0).toFixed(2),
      memo: log.memo || '',
      postedAt: log.postedAt || ''
    }));

  const orderRows = [...settled, ...inFlight]
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
    .slice(0, 40)
    .map(order => ({
      id: order.id,
      state: order.state,
      amountYuan: yuan(unitsOf(order)),
      quantity: (order.items || []).filter(item => item.barterMerchantId === merchant.id).reduce((n, item) => n + Number(item.quantity || 0), 0),
      settled: order.state === 'completed',
      refunded: order.state === 'refunded',
      at: order.updatedAt || order.createdAt || ''
    }));

  return {
    merchant: view,
    member: {
      id: member.id || merchant.memberId || '',
      name: member.name || merchant.memberName || '（未关联会员）',
      memberId: member.memberId || '',
      wechatBound: (() => {
        // 绑定关系不在 members 上，在 wechat_identities；老库可能没这张表，读不到就当未绑定
        try { return Boolean(store.db.prepare('SELECT 1 FROM wechat_identities WHERE member_id=?').get(member.id || merchant.memberId || '')); } catch { return false; }
      })(),
      status: member.status || ''
    },
    sales: {
      orderCount: settled.length,
      pendingCount: inFlight.length,
      grossYuan: centsText(grossCents),
      refundYuan: centsText(refundCents),
      netYuan: centsText(netCents),
      pendingYuan: yuan(inFlight.reduce((n, o) => n + unitsOf(o), 0)),
      avgYuan: settled.length ? (netCents / 100 / settled.length).toFixed(2) : '0.00'
    },
    voucher: {
      selfWarehouse,
      issuedYuan: yuan(issuedUnits),
      reversedYuan: yuan(reversedUnits),
      debtYuan: yuan(debtUnits),
      netYuan: netYuan.toFixed(2),
      balanceYuan: balanceYuan.toFixed(2),
      spentYuan: spentYuan.toFixed(2),
      externalVoucher,
      referrerYuan: yuan(referrerUnits),
      platformYuan: yuan(platformUnits)
    },
    fee: {
      serviceFeeBps: rule.serviceFeeBps,
      // 保证金已取消：服务费改为按净销售额直接计提，只作账目参考，不再从押金扣
      accruedYuan: centsText(Math.floor(netCents * Number(rule.serviceFeeBps || 0) / 10000)),
      // 2026-12-03 上架算力费：除总仓外，成交额 × 比例从商家算力积分划给平台
      accelFeeBps: Number(rule.accelFeeBps || 0),
      accelChargedYuan: yuan(accelFeeUnits)
    },
    products,
    orders: orderRows,
    entries,
    points: {
      balanceYuan: Number(member.reportingPoints || 0).toFixed(2),
      accelFeeBps: Number(rule.accelFeeBps || 0),
      chargedYuan: yuan(accelFeeUnits),
      entries: pointsEntries
    },
    generatedAt: iso(Date.now())
  };
}

export function barterOverview(store) {
  const rule = barterRule(store);
  const merchants = store.all(merchantsKind).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const products = barterProducts(store);
  const rewards = store.all(rewardsKind);
  const issuedUnits = rewards.filter(r => r.status !== 'void').reduce((n, r) => n + Number(r.units || 0), 0);
  const reversedUnits = rewards.reduce((n, r) => n + Number(r.reversedUnits || 0), 0);
  const debtUnits = rewards.reduce((n, r) => n + Number(r.debtUnits || 0), 0);
  // 保证金台账已删除，累计销售额改为直接从已结算订单汇总（含退款冲减）
  const soldCents = Math.max(0, store.orders()
    .filter(o => isBarterOrder(o) && ['completed', 'refunded'].includes(o.state))
    .reduce((n, o) => {
      const units = Number(o.paymentPolicy?.electronicUnits || o.paymentPolicy?.totalUnits || Number(o.totalCents || 0) * 100) || 0;
      return n + unitsToCents(units) - Number(o.refundedCents || 0);
    }, 0));
  return {
    rule,
    stats: {
      merchantCount: merchants.length,
      activeCount: merchants.filter(m => m.status === 'active').length,
      pendingCount: merchants.filter(m => m.status === 'applying').length,
      productCount: products.length,
      pendingReviewCount: products.filter(p => !p.barterApprovedAt || p.status === 'pending').length,
      soldYuan: centsText(soldCents),
      issuedYuan: yuan(issuedUnits),
      reversedYuan: yuan(reversedUnits),
      debtYuan: yuan(debtUnits),
      platformYuan: yuan(rewards.filter(r => r.role === 'platform').reduce((n, r) => n + Number(r.units || 0) - Number(r.reversedUnits || 0), 0)),
      // 自营仓货款与平台分成分开统计：两者都留在平台侧，但来源不同，对账时不能混
      platformSelfYuan: yuan(rewards.filter(r => r.role === 'platform_self').reduce((n, r) => n + Number(r.units || 0) - Number(r.reversedUnits || 0), 0)),
      // 上架算力费（2026-12-03）：从商家算力积分划给平台的部分，与券分成无关，单独一栏
      accelFeeYuan: yuan(rewards.reduce((n, r) => n + Math.max(0, Number(r.accelFeeUnits || 0) - Number(r.accelFeeRefundedUnits || 0)), 0))
    },
    statusLabels: merchantStatusLabels,
    merchants: merchants.map(row => merchantView(store, row)),
    products: products.sort((a, b) => String(b.barterApprovedAt || '').localeCompare(String(a.barterApprovedAt || ''))).map(p => productView(store, p)),
    rewards: rewards.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 100).map(row => ({
      id: row.id, orderId: row.orderId, merchantName: row.merchantName || '', memberName: row.memberName || '',
      role: row.role === 'merchant' ? '商家' : row.role === 'platform' ? '平台' : row.role === 'platform_self' ? '平台自营' : '推荐人', bps: row.bps, amountYuan: row.amountYuan || yuan(row.units),
      reversedYuan: yuan(row.reversedUnits), debtYuan: yuan(row.debtUnits), status: row.status, createdAt: row.createdAt || '',
      accelFeeYuan: yuan(row.accelFeeUnits)
    }))
  };
}

/** 后台商品表单用：归属易货商户下拉选项（只列未退出的商户） */
export function barterMerchantOptions(store) {
  return store.all(merchantsKind)
    .filter(row => row.status !== 'exited')
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(row => ({ id: row.id, name: row.name, status: row.status, statusLabel: merchantStatusLabels[row.status] || row.status }));
}

/** 会员端：易货商品详情（含归属商户、市场零售价、核价说明） */
export function barterProductDetail(store, id) {
  const rule = barterRule(store);
  if (!rule.enabled) fail('易货专区暂未开放', 403);
  const product = store.get('products', id);
  if (!product || product.placement !== barterArea) fail('易货商品不存在', 404);
  if (product.status !== 'normal') fail('该商品已下架', 404);
  // 自营模式下只卖平台主店的货：商家易货商品即便仍是 normal 也不得在游客端打开。
  if (!publicProductVisible(store, product)) fail('该商品已下架', 404);
  const view = productView(store, product);
  // 易货的券价与运费不是同一币种：运费是人民币（要付给快递），按 1 元 = 3 券折算后才能相加。
  // 这里只给「起价」（单件、一区），精确金额在确认订单时按收货地址和实际件数算。
  const template = store.get('freight', product.freightId || 'default');
  const shippingCents = template && template.status === 'normal' ? fromFreightCents(store, template, product) : 0;
  const pickupCents = Math.round(Number(product.memberPrice || 0) * 100);
  return {
    ...view,
    pickupPriceYuan: (pickupCents / 100).toFixed(2),
    deliveryFromPriceYuan: ((pickupCents + barterFreightCents(shippingCents)) / 100).toFixed(2),
    shippingCostYuan: (shippingCents / 100).toFixed(2),
    notice: '易货专区全部以抵扣券结算，不支持现金支付。',
    // 易货也按货在哪判定履约：供应链代发的只能配送，本地现货可自提。
    pickupDisabled: pickupForbidden(store, product.id),
    description: product.description || '',
    content: product.content || '',
    images: [...new Set([...(Array.isArray(product.mainImages) ? product.mainImages : []), product.image].filter(Boolean))],
    detailImages: Array.isArray(product.detailImages) ? product.detailImages.filter(Boolean) : [],
    // 规格图要下发给前台：选了「全黑」顶部就该换成全黑的实拍图，否则四档看起来一模一样。
    skus: (product.skus || []).map(sku => ({ id: sku.id, name: sku.name, price: Number(sku.price || 0).toFixed(2), stock: sku.stock, image: sku.image || '' }))
  };
}

/** 会员端：易货专区首页（商品 + 所属商户） */
export function barterStorefront(store, now = Date.now()) {
  const rule = barterRule(store);
  if (!rule.enabled) return { enabled: false, products: [], notice: '易货专区暂未开放' };
  const products = barterProducts(store).filter(p => publicProductVisible(store, p) && Number(p.memberPrice) > 0);
  const categories = ['推荐', ...[...new Set(products.map(p => p.category).filter(Boolean))]];
  // 首屏与好物优选同一套装修口径：横幅（图/视频）+ 左右两个爆款位，7 天不设自动取销量前二。
  // 价格是**券**不是人民币，所以这里给的是 price（券数，两位小数字符串）+ 原市场价，
  // 前台按「券 X」渲染，不能套好物优选那个 ¥ 模板。
  const decor = resolveDecor(store, {
    scope: 'barter',
    pool: products,
    now,
    mapProduct: p => {
      const view = productView(store, p);
      return {
        id: view.id,
        name: view.name,
        image: view.image,
        price: Number(p.memberPrice || 0).toFixed(2),
        retailPrice: Number(view.retailPriceYuan) > 0 ? view.retailPriceYuan : ''
      };
    }
  });
  return {
    enabled: true,
    notice: '易货专区全部以抵扣券结算，不支持现金支付。',
    categories,
    decor,
    products: products.map(p => {
      const view = productView(store, p);
      return { id: view.id, name: view.name, image: view.image, price: Number(p.memberPrice || 0), priceYuan: view.approvedPriceYuan, retailPriceYuan: view.retailPriceYuan, merchantName: view.merchantName, stock: view.stock, category: p.category || '', imageHeight: Number(p.imageHeight) || 348 };
    })
  };
}

export { productView as barterProductView };
