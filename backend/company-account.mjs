/**
 * 平台方账本（2026-11-29 改造：发行方从「虚拟公司账户」换成真实会员「渔洲易选」）
 *
 * ## 为什么要它
 * 改造前，会员余额是"凭空加上去"的：发放消费券、赠送抵扣券、发算力积分，
 * 都只改会员自己的余额，账上没有对应科目。于是两个问题永远答不上来：
 *   1. 平台到底一共发出去了多少权益？还剩多少没被消费掉？
 *   2. 某个会员余额被改错（直接改库、脚本、bug）时，没有任何参照能发现。
 *
 * ## 记账模型
 * 每个币种各自成立恒等式：
 *
 *     总账号余额 ＋ Σ 全体会员余额 ＝ 0
 *
 * 总账号就是第一个会员「渔洲易选」（见 root-account.mjs），余额恒为负数或 0，
 * 绝对值表示"已发行、尚未被核销的权益"，会计上是平台对会员的负债。
 * 这条等式不是月底算出来的，是记账时同时写两条腿保证的。
 *
 * 本文件保留「公司总账户」这个名字与页面结构，但**不再单独存余额**：
 * companyAccount() 返回的是总账号余额的视图，读写都落到那个会员身上，
 * 避免出现「公司账户」与「总账号」两套数据互相漂移。
 *
 * ## 与现金的关系
 * 现金是另一层，绝不与券相加（沿用 business-reports 的口径，混加会得到无法与渠道账单核对的虚高数字）：
 *
 *     现金结余 ＝ 渠道实收 － 原路退回
 */
import { accounts, accountKeys, accountLabel } from './account-registry.mjs';
import { isOfflineWechatRefundReceipt } from './offline-refund-sources.mjs';
import { resolveRange } from './date-range.mjs';
import { alignRootAccount, memberTotalsWithoutRoot, reconcileRootAccount, rootBalances, rootLogKind, rootMemberId, rootMemberName, rootUnitsText } from './root-account.mjs';

export const companyAccountKind = 'companyAccounts';
export const companyLogKind = rootLogKind;
export const companyAccountId = 'company-account';

/** 记账单位是万分之一元，与会员账户一致（scale = 10000） */
export const companyScale = 10000;

const emptyBalances = () => Object.fromEntries(accountKeys.map(key => [key, 0]));

function normalize(row) {
  const balances = { ...emptyBalances() };
  for (const key of accountKeys) {
    const value = Number(row?.balances?.[key] ?? 0);
    balances[key] = Number.isSafeInteger(value) ? value : 0;
  }
  return { ...row, balances };
}

/** 取总账号视图；不存在就先建出来（建出来是零余额，恒等式天然成立）。 */
export function companyAccount(store) {
  return normalize({
    id: companyAccountId,
    memberId: rootMemberId,
    name: rootMemberName + '总账号',
    balances: rootBalances(store),
    opened: true,
    openedAt: '',
    note: '平台总账号：已发行的权益记为负数，与全体会员余额之和互为镜像'
  });
}

/**
 * 兼容旧调用：会员余额合计。总账号自己不算在内（否则同一份权益被算两次）。
 */
export function memberBalanceTotals(store, { includeTrash = false } = {}) {
  return memberTotalsWithoutRoot(store, { includeTrash });
}

/** 对账：总账号余额 + 会员合计 应为 0。差额即错账金额。 */
export function reconcileCompany(store) {
  const base = reconcileRootAccount(store);
  const rows = base.rows.map(item => ({
    key: item.key,
    label: accountLabel(item.key),
    companyUnits: item.rootUnits,
    memberUnits: item.memberUnits,
    diffUnits: item.diffUnits,
    ok: item.ok,
    trashUnits: item.trashUnits
  }));
  return { ok: rows.every(item => item.ok), opened: true, openedAt: '', rows, checkedAt: base.checkedAt };
}

/** 精确四位小数，正负都支持（总账号余额是负数，不能用只认非负的 formatAccount） */
export const companyUnitsText = rootUnitsText;

const centsText = cents => (Number(cents || 0) / 100).toFixed(2);

const timeOf = value => { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : 0; };

/**
 * 商城类订单的真实现金（分）。口径与 business-reports.orderCashCents 完全一致：
 * 只认 wechatPayment 成功记录；套餐类订单微信到账后补写的是 cashPayment 凭据。
 * 本地调试记账（local-bookkeeping / local-cash-record）一律为 0。
 */
function mallCashOf(order) {
  const payment = order?.wechatPayment;
  if (payment && payment.source === 'wechat-pay' && payment.tradeState === 'SUCCESS') {
    const cents = Number(payment.amountCents);
    if (Number.isSafeInteger(cents) && cents > 0) return { cents, at: payment.paidAt, transactionId: payment.transactionId || '' };
  }
  const receipt = order?.cashPayment;
  if (receipt && receipt.source === 'wechat-pay') {
    const cents = Number(receipt.cashCents);
    if (Number.isSafeInteger(cents) && cents > 0) return { cents, at: receipt.paidAt, transactionId: receipt.transactionId || '' };
  }
  return null;
}

function offlineCashOf(order) {
  const payment = order?.wechatPayment;
  if (payment && payment.source === 'wechat-pay' && payment.tradeState === 'SUCCESS') {
    const cents = Number(payment.amountCents);
    if (Number.isSafeInteger(cents) && cents > 0) return { cents, at: payment.paidAt, transactionId: payment.transactionId || '' };
  }
  const receipt = order?.paymentReceipt;
  if (receipt && receipt.source === 'wechat-pay') {
    const cents = Number(receipt.cashCents);
    if (Number.isSafeInteger(cents) && cents > 0) {
      const at = receipt.paidAt || (order.events || []).find(event => event.type === 'paid')?.at || order.createdAt;
      return { cents, at, transactionId: receipt.transactionId || order.outTradeNo || '' };
    }
  }
  return null;
}

/** 退款里的真实现金：只认原路退回，本地记账冲销不算 */
function refundCashOf(record) {
  const cash = Number(record?.wechat?.cashCents);
  if (Number.isSafeInteger(cash) && cash > 0) return cash;
  if (['wechat', 'suixingpay'].includes(record?.refundMode)) {
    const fallback = Number(record?.refundCents);
    if (Number.isSafeInteger(fallback) && fallback > 0) return fallback;
  }
  return 0;
}

/**
 * 现金台账：从真实收款凭据派生，不另存余额。
 * 每条都能追到订单号与渠道交易号，可直接与商户账单逐笔核。
 *
 * 支持按北京时间自然日筛选（from/to 或 days）。默认 days = 0 即不限时间，
 * 这样脚本与其它调用方拿到的仍是全量；只有后台页面显式传区间才裁剪。
 * 注意：incomeCents / refundCents / netCents 三个合计**始终是全量**，
 * 卡片上标的就是「累计」，不能跟着区间变，否则同一屏里两个口径会打架。
 */
export function cashLedger(store, { limit = 200, from = '', to = '', days = 0 } = {}) {
  const entries = [];
  for (const order of store.orders()) {
    const cash = mallCashOf(order);
    if (!cash) continue;
    entries.push({
      at: cash.at || order.createdAt,
      board: order.purchaseArea || 'mall',
      boardLabel: '商城订单',
      kind: 'income',
      cents: cash.cents,
      orderId: order.id,
      memberId: order.memberId,
      transactionId: cash.transactionId,
      note: order.productName || order.title || ''
    });
  }
  for (const order of store.all('offlineOrders')) {
    if (order.source === 'synthetic') continue;
    const cash = offlineCashOf(order);
    if (!cash) continue;
    entries.push({
      at: cash.at || order.createdAt,
      board: 'offline',
      boardLabel: '线下门店',
      kind: 'income',
      cents: cash.cents,
      orderId: order.id,
      memberId: order.memberId,
      transactionId: cash.transactionId,
      note: order.productName || ''
    });
  }
  for (const record of store.all('refunds')) {
    if (record.status !== 'approved' && record.status !== 'successed') continue;
    const cents = refundCashOf(record);
    if (!cents) continue;
    entries.push({
      at: record.settledAt || record.approvedAt || record.updatedAt,
      board: 'mall',
      boardLabel: '商城退款',
      kind: 'refund',
      cents,
      orderId: record.orderId || '',
      memberId: record.memberId || '',
      transactionId: record.wechat?.outRefundNo || record.outRefundNo || '',
      note: record.reason || '原路退回'
    });
  }
  for (const order of store.all('offlineOrders')) {
    const receipt = order.refundReceipt;
    // 门店退款的 source 是 'wechat-pay-refund' / 'wechat-pay-refund-manual'，
    // 不是付款凭证那个 'wechat-pay'。曾经照 'wechat-pay' 判断，把门店原路退款全漏了。
    if (!isOfflineWechatRefundReceipt(receipt)) continue;
    const cents = Number(receipt.cashCents);
    if (!Number.isSafeInteger(cents) || cents <= 0) continue;
    entries.push({
      at: receipt.returnedAt || (order.events || []).find(event => event.type === 'refunded')?.at || order.updatedAt,
      board: 'offline',
      boardLabel: '门店退款',
      kind: 'refund',
      cents,
      orderId: order.id,
      memberId: order.memberId,
      transactionId: receipt.transactionId || '',
      note: receipt.reason || '原路退回'
    });
  }
  entries.sort((a, b) => timeOf(b.at) - timeOf(a.at));
  const incomeCents = entries.filter(item => item.kind === 'income').reduce((n, item) => n + item.cents, 0);
  const refundCents = entries.filter(item => item.kind === 'refund').reduce((n, item) => n + item.cents, 0);
  const { range, lower, upper, label } = resolveRange({ from, to, days });
  // 时间戳缺失的分录保留，理由同流水：宁可多显示，不能让现金凭据在筛选后凭空消失。
  const inRange = entries.filter(item => !timeOf(item.at) || (timeOf(item.at) >= lower && timeOf(item.at) <= upper));
  return {
    entries: inRange.slice(0, limit),
    total: inRange.length,
    allTotal: entries.length,
    incomeCents,
    refundCents,
    netCents: incomeCents - refundCents,
    range,
    rangeLabel: label
  };
}

/**
 * 后台页面用的一次性取数。
 *
 * 最近记账流水与现金台账的筛选口径：
 *   - 给了 from / to（YYYY-MM-DD，北京时间自然日）就按闭区间查，只给一端是单向开放；
 *   - 没给日期时按 days 取最近 N 天，days = 0 表示不限时间（看全量）。
 * 流水条数用 logLimit、现金条数用 cashLimit，互不牵动（以前共用 limit，放大其中一个会连带另一个）。
 * 现金台账有自己的一套日期参数（cashFrom/cashTo/cashDays），两个面板各查各的，互不影响。
 */
export function companyAccountView(store, {
  limit = 60, logLimit = limit, from = '', to = '', days = 3,
  cashLimit = limit, cashFrom = '', cashTo = '', cashDays = 3
} = {}) {
  const row = companyAccount(store);
  const reconcile = reconcileCompany(store);
  const cashCap = Math.max(0, Math.min(Number(cashLimit) || 60, 500));
  const cash = cashLedger(store, { limit: cashCap, from: cashFrom, to: cashTo, days: cashDays });
  const members = store.all('members').length;
  const cap = Math.max(1, Math.min(Number(logLimit) || 60, 500));
  const { range, span, lower, upper, label: rangeLabel } = resolveRange({ from, to, days });
  const timeOf = item => {
    const value = Date.parse(item.postedAt || item.updatedAt || '');
    return Number.isFinite(value) ? value : 0;
  };
  // 时间戳缺失的分录不要静默吞掉：宁可多显示，也不能让账目在筛选后凭空消失。
  const matched = store.all(companyLogKind)
    .filter(item => !timeOf(item) || (timeOf(item) >= lower && timeOf(item) <= upper))
    .sort((a, b) => timeOf(b) - timeOf(a));
  const logs = matched.slice(0, cap).map(item => {
    const member = item.memberId ? store.get('members', item.memberId) : null;
    return {
      id: item.id,
      currency: item.currency,
      currencyLabel: accountLabel(item.currency),
      unitsText: companyUnitsText(item.units),
      direction: item.direction,
      type: item.type,
      memberId: item.memberId,
      memberName: member?.name || '',
      memberNo: member?.memberId || '',
      serviceId: item.service_ids,
      note: item.memo,
      actor: item.actor,
      postedAt: item.postedAt
    };
  });
  return {
    balanceRows: reconcile.rows.map(item => ({
      ...item,
      companyText: companyUnitsText(item.companyUnits),
      memberText: companyUnitsText(item.memberUnits),
      diffText: companyUnitsText(item.diffUnits),
      trashText: item.trashUnits ? companyUnitsText(item.trashUnits) : ''
    })),
    reconcile: { ok: reconcile.ok, opened: reconcile.opened, openedAt: reconcile.openedAt, checkedAt: reconcile.checkedAt },
    cash: {
      incomeText: centsText(cash.incomeCents),
      refundText: centsText(cash.refundCents),
      netText: centsText(cash.netCents),
      netCents: cash.netCents,
      total: cash.total,
      allTotal: cash.allTotal,
      entries: cash.entries.map(item => ({ ...item, amountText: centsText(item.cents) })),
      range: cash.range,
      rangeLabel: cash.rangeLabel
    },
    logs,
    logsTotal: matched.length,
    logLimit: cap,
    logRange: {
      from: range.from,
      to: range.to,
      mode: range.mode,
      days: span,
      label: rangeLabel
    },
    members
  };
}

/**
 * 期初建账：把总账号余额一次性设成「其它会员余额合计的相反数」。
 * 首次上线时用一次；之后每次重跑只补差额，用于处理期初之后才冒出来的存量余额。
 */
export function openCompanyAccount(store, { at = new Date().toISOString(), actor = 'system', apply = false } = {}) {
  if (!apply) {
    const totals = memberTotalsWithoutRoot(store), current = rootBalances(store);
    const plan = accountKeys
      .map(key => ({ key, label: accountLabel(key), target: -totals[key], current: current[key], delta: -totals[key] - current[key] }))
      .filter(item => item.delta !== 0);
    return { applied: false, opened: true, plan };
  }
  const result = alignRootAccount(store, { at, actor });
  return { applied: result.applied, opened: true, plan: result.plan };
}
