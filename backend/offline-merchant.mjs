import { createHash } from 'node:crypto';
import { fail } from './domain.mjs';
import { offlinePaymentStatus, payOfflineMerchantWithdrawal } from './offline-payment-provider.mjs';
import { assertSettlementAllowed } from './business-model.mjs';

const model = 'offline-cash-consumption-v1';
const time = value => new Date(value).toISOString();
const hash = (...parts) => createHash('sha256').update(parts.join('\0')).digest('hex');
const integer = (value, label, min, max) => {
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value))) fail(label + '不正确');
  const n = Number(value); if (!Number.isSafeInteger(n) || n < min || n > max) fail(label + '不正确'); return n;
};
const text = (value, label, max = 100) => { if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail('请填写' + label); return value.trim(); };
const actorId = actor => actor?.subject || 'offline-settlement';
const admin = actor => { if (actor?.role !== 'admin') fail('请登录平台后台', 401); };
const member = (store, actor) => { const row = actor?.role === 'member' && store.get('members', actor.subject); if (!row || row.status !== 'normal' || row.source === 'synthetic') fail('请使用有效会员身份', 403); return row; };
const version = (row, input) => { if (input.version !== row.version) fail('资料已更新，请刷新重试', 409); };
const amount = value => { if (!['number', 'string'].includes(typeof value) || !/^\d+(\.\d{1,2})?$/.test(String(value))) fail('金额最多两位小数'); const n = Math.round(Number(value) * 100); if (!Number.isSafeInteger(n) || n <= 0 || n > 10000000000) fail('金额不正确'); return n; };
const requestId = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(value)) fail('缺少有效提交编号'); return value; };
const bookName = book => book === 'simulation' ? '演示账（不可真实打款）' : '消费券结算实账';
export const settlementSettings = store => store.setting('offlineSettlement') || { enabled: false, waitDays: null, revision: 0 };
export function saveSettlementSettings(store, input, actor) {
  admin(actor);
  assertSettlementAllowed(store, input.enabled === true);
  return store.transaction(() => {
    const old = settlementSettings(store);
    if (input.revision !== old.revision) fail('设置已更新，请刷新重试', 409);
    if (typeof input.enabled !== 'boolean') fail('结算启用状态不正确');
    const waitDays = input.waitDays === '' || input.waitDays === null ? null : integer(input.waitDays, '等待天数', 1, 3650);
    if (input.enabled && waitDays === null) fail('启用前请填写全平台等待天数');
    const row = { enabled: input.enabled, waitDays, revision: old.revision + 1, updatedBy: actor.subject, updatedAt: time(Date.now()) };
    store.setting('offlineSettlement', row); store.audit(actor.subject, '设置门店消费券结算', JSON.stringify(row)); return row;
  });
}
export function offlineStoreFinanceFields(store, old, input) {
  const ownerMemberId = input.ownerMemberId === undefined ? old?.ownerMemberId || '' : typeof input.ownerMemberId === 'string' ? input.ownerMemberId.trim() : fail('店主会员不正确');
  let feeBps = old?.feeBps ?? null;
  if (input.serviceFeePercent !== undefined) {
    const value = input.serviceFeePercent;
    if (value === '' || value === null) feeBps = null;
    else { if (!['number', 'string'].includes(typeof value) || !/^\d{1,3}(\.\d{1,2})?$/.test(String(value))) fail('服务费率需为0至100，最多两位小数'); feeBps = Math.round(Number(value) * 100); if (feeBps > 10000) fail('服务费率不能超过100%'); }
  }
  if (ownerMemberId) {
    const owner = store.get('members', ownerMemberId);
    if (!owner || owner.status !== 'normal' || owner.source === 'synthetic') fail('请选择正常的非样本店主会员');
    if (old?.tenantId && owner.tenantId !== old.tenantId) fail('店主与门店须属于同一平台');
  }
  if (old && (old.ownerMemberId || '') !== ownerMemberId && (store.all('offlineOrders').some(o => o.storeId === old.id && o.merchantSettlement?.ownerMemberId) || store.all('offlineMerchantAccounts').some(a => a.storeId === old.id))) fail('门店已有结算归属记录，不能直接更换店主，请先办理资金移交', 409);
  return { ownerMemberId, feeBps, tenantId: old?.tenantId || (ownerMemberId && store.get('members', ownerMemberId)?.tenantId) || 'local-platform' };
}
export function offlineSettlementSnapshot(store, shop) {
  const settings = settlementSettings(store);
  const configured = settings.enabled && Number.isInteger(settings.waitDays) && shop.ownerMemberId && Number.isInteger(shop.feeBps);
  return { model, configured: Boolean(configured), ownerMemberId: shop.ownerMemberId || '', feeBps: shop.feeBps ?? null, waitDays: settings.waitDays, settingsRevision: settings.revision };
}
export function queueOfflineSettlement(store, order) {
  const plan = order.merchantSettlement;
  if (plan?.model !== model || store.get('offlineMerchantSettlements', order.id)) return;
  const receipt = order.paymentReceipt;
  if (!receipt || receipt.cashCents !== order.cashCents || receipt.electronicUnits !== order.electronicUnits || receipt.consumptionUnits !== order.consumptionUnits) fail('门店结算付款凭证不一致', 409);
  const consumptionCents = order.consumptionUnits / 100;
  if (!Number.isSafeInteger(consumptionCents)) fail('消费券结算金额精度不正确', 409);
  const baseCents = order.cashCents + consumptionCents;
  const feeCents = Number.isInteger(plan.feeBps) ? Number((BigInt(baseCents) * BigInt(plan.feeBps) + 5000n) / 10000n) : null;
  const book = receipt.source === 'local-cash-record' ? 'simulation' : 'live';
  // 渠道实收是真实到账的现金，必须进结算；本地调试记账只允许进演示账
  const eligible = plan.configured && ['local-cash-record', 'platform-accounts', 'wechat-pay'].includes(receipt.source) && (order.cashCents === 0 || book === 'simulation' || receipt.source === 'wechat-pay');
  const row = { orderId: order.id, storeId: order.storeId, storeName: order.storeName, ownerMemberId: plan.ownerMemberId, productName: order.productName, quantity: order.quantity, book, model, cashCents: order.cashCents, electronicExcludedCents: order.electronicUnits / 100, consumptionCents, baseCents, feeBps: plan.feeBps, feeCents, waitDays: plan.waitDays, status: eligible ? 'waiting' : 'configuration_missing', redeemedAt: order.redeemedAt, dueAt: eligible ? time(Date.parse(order.redeemedAt) + plan.waitDays * 86400000) : null, cashStatus: order.cashCents === 0 ? 'not_needed' : book === 'simulation' ? 'simulation_no_payout' : 'provider_unconfigured' };
  store.put('offlineMerchantSettlements', order.id, row);
}
const accountId = row => 'OFFMA-' + hash(row.storeId, row.ownerMemberId, row.book).slice(0, 40);
function accountFor(store, row) {
  return store.get('offlineMerchantAccounts', accountId(row)) || { id: accountId(row), storeId: row.storeId, storeName: row.storeName, ownerMemberId: row.ownerMemberId, book: row.book, availableCents: 0, frozenCents: 0, debtCents: 0, feeAssessedCents: 0, feeCollectedCents: 0, creditedCents: 0, paidCents: 0, version: 0 };
}
function entry(store, account, type, sourceId, before, after, extra = {}) {
  const id = 'OFFML-' + hash(account.id, type, sourceId).slice(0, 40);
  if (store.get('offlineMerchantLedger', id)) fail('商家账目来源已处理', 409);
  return store.put('offlineMerchantLedger', id, { accountId: account.id, storeId: account.storeId, ownerMemberId: account.ownerMemberId, book: account.book, type, sourceId, before, after, ...extra });
}
const balances = a => ({ availableCents: a.availableCents, frozenCents: a.frozenCents, debtCents: a.debtCents });
export function runOfflineSettlements(store, { now = Date.now() } = {}) {
  const due = store.all('offlineMerchantSettlements').filter(r => r.status === 'waiting' && Date.parse(r.dueAt) <= now).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || a.orderId.localeCompare(b.orderId));
  const result = { settled: 0, errors: [] };
  for (const candidate of due) {
    try {
      const changed = store.transaction(() => {
        const row = store.get('offlineMerchantSettlements', candidate.id);
        if (row.status !== 'waiting') return false;
        const order = store.get('offlineOrders', row.orderId), owner = store.get('members', row.ownerMemberId);
        if (!order || order.status !== 'redeemed' || !order.paymentReceipt || !owner || owner.status !== 'normal' || owner.source === 'synthetic') fail('结算来源或店主不可用', 409);
        const account = accountFor(store, row), before = balances(account), feeDue = account.debtCents + row.feeCents;
        const collected = Math.min(row.consumptionCents, feeDue), net = row.consumptionCents - collected;
        account.availableCents += net; account.debtCents = feeDue - collected; account.feeAssessedCents += row.feeCents; account.feeCollectedCents += collected; account.creditedCents += net;
        for (const n of Object.values(balances(account))) if (!Number.isSafeInteger(n) || n < 0) fail('商家账目金额超限');
        store.put('offlineMerchantAccounts', account.id, account, account.version);
        const postedAt = time(now), ledger = entry(store, account, 'settlement', row.orderId, before, balances(account), { feeCents: row.feeCents, collectedCents: collected, netCents: net, postedAt });
        store.put('offlineMerchantSettlements', row.id, { ...row, status: 'credited', accountId: account.id, debtBeforeCents: before.debtCents, collectedCents: collected, netCents: net, debtAfterCents: account.debtCents, creditedAt: postedAt, ledgerId: ledger.id }, row.version);
        store.audit('offline-settlement', '门店消费券净额结算（' + account.book + '）', row.id); return true;
      });
      if (changed) result.settled++;
    } catch (error) { result.errors.push({ id: candidate.id, message: error.message }); }
  }
  return result;
}
function ownAccount(store, id, actor) {
  member(store, actor); const account = typeof id === 'string' && store.get('offlineMerchantAccounts', id);
  if (!account || account.ownerMemberId !== actor.subject) fail('商家账户不存在', 404); return account;
}
const withdrawalView = r => { const { accountNumber, digest, ...safe } = r; const tail = r.accountLast4 || accountNumber?.slice(-4); return { ...safe, maskedAccount: tail ? '****' + tail : '', bookName: bookName(r.book) }; };
export function requestMerchantWithdrawal(store, input, actor) {
  return store.transaction(() => {
    member(store, actor);
    const rid = requestId(input.requestId), id = 'OFFMW-' + hash(actor.subject, rid).slice(0, 40);
    const cents = amount(input.amount), payeeName = text(input.payeeName, '收款人'), bankName = text(input.bankName, '收款银行或机构'), accountNumber = text(input.accountNumber, '收款账号', 100);
    const digest = hash(String(input.accountId), String(cents), payeeName, bankName, accountNumber), old = store.get('offlineMerchantWithdrawals', id);
    if (old) { if (old.ownerMemberId !== actor.subject || old.digest !== digest) fail('提交编号已用于其它提现申请', 409); return withdrawalView(old); }
    const account = ownAccount(store, input.accountId, actor); version(account, input);
    if (account.availableCents < cents) fail('商家可提现余额不足', 409);
    const before = balances(account); account.availableCents -= cents; account.frozenCents += cents;
    store.put('offlineMerchantAccounts', account.id, account, account.version);
    entry(store, account, 'withdrawal_hold', id, before, balances(account), { amountCents: cents, actor: actor.subject });
    const row = store.put('offlineMerchantWithdrawals', id, { accountId: account.id, storeId: account.storeId, storeName: account.storeName, ownerMemberId: actor.subject, book: account.book, amountCents: cents, payeeName, bankName, accountLast4: accountNumber.slice(-4), receiverStatus: 'unverified', digest, status: 'requested' });
    store.audit(actor.subject, '申请门店商家提现（' + account.book + '）', id); return withdrawalView(row);
  });
}
export function merchantWithdrawalAction(store, id, action, input, actor, { localDemo = false } = {}) {
  admin(actor);
  if (!['approve', 'reject', 'payout', 'complete-simulation'].includes(action)) fail('提现操作不存在', 404);
  return store.transaction(() => {
    const row = store.get('offlineMerchantWithdrawals', id); if (!row) fail('提现申请不存在', 404);
    if ((action === 'approve' && row.status === 'approved') || (action === 'reject' && row.status === 'rejected') || (action === 'complete-simulation' && row.status === 'simulation_paid')) return withdrawalView(row);
    version(row, input);
    const reason = text(input.reason, '审核说明', 500), account = store.get('offlineMerchantAccounts', row.accountId);
    if (!account || account.frozenCents < row.amountCents) fail('提现冻结凭据不一致', 409);
    const before = balances(account);
    if (action === 'approve') { if (row.status !== 'requested') fail('当前提现状态不能审核通过', 409); row.status = 'approved'; }
    if (action === 'reject') {
      if (!['requested', 'approved'].includes(row.status)) fail('当前提现状态不能驳回', 409);
      account.availableCents += row.amountCents; account.frozenCents -= row.amountCents; row.status = 'rejected';
      store.put('offlineMerchantAccounts', account.id, account, account.version); entry(store, account, 'withdrawal_release', id, before, balances(account), { actor: actor.subject });
    }
    if (action === 'payout') { if (row.status !== 'approved') fail('请先审核提现申请', 409); if (row.book !== 'live') fail('演示账不可发起真实打款', 403); if (row.receiverStatus !== 'verified') fail('支付接口及收款账户核验尚未接入，保留待打款状态', 503); payOfflineMerchantWithdrawal({ withdrawal: row }); }
    if (action === 'complete-simulation') {
      if (!localDemo || row.book !== 'simulation' || row.status !== 'approved' || input.confirmSimulation !== true) fail('只允许明确确认本地演示提现完成，不可标记真实打款', 403);
      row.reference = text(input.reference, '演示记录凭据', 200); row.status = 'simulation_paid'; row.paidAt = time(Date.now());
      account.frozenCents -= row.amountCents; account.paidCents += row.amountCents;
      store.put('offlineMerchantAccounts', account.id, account, account.version); entry(store, account, 'withdrawal_simulation_paid', id, before, balances(account), { actor: actor.subject, reference: row.reference });
    }
    row.review = { reason, actor: actor.subject, at: time(Date.now()) };
    store.audit(actor.subject, '门店提现：' + action, id); return withdrawalView(store.put('offlineMerchantWithdrawals', id, row, row.version));
  });
}
export function hasOfflineMerchant(store, memberId) { return store.all('stores').some(s => s.ownerMemberId === memberId) || store.all('offlineMerchantAccounts').some(a => a.ownerMemberId === memberId); }
export function merchantFinance(store, actor, params = new URLSearchParams()) {
  const isAdmin = actor?.role === 'admin'; if (!isAdmin) member(store, actor);
  const owned = row => isAdmin || row.ownerMemberId === actor.subject;
  const storeId = params.get('storeId') || '';
  const book = params.get('book') || ''; if (!['', 'live', 'simulation'].includes(book)) fail('账目类型不正确');
  const accounts = store.all('offlineMerchantAccounts').filter(owned);
  const stores = store.all('stores').filter(s => (isAdmin && s.source !== 'synthetic') || s.ownerMemberId === actor.subject || accounts.some(a => a.storeId === s.id)).map(s => ({ id: s.id, name: s.name, ownerMemberId: s.ownerMemberId || '', serviceFeePercent: s.feeBps === null || s.feeBps === undefined ? '' : s.feeBps / 100, status: s.status }));
  if (storeId && !stores.some(s => s.id === storeId)) fail('门店不存在或无权查看', 404);
  const selected = row => (!storeId || row.storeId === storeId) && (!book || row.book === book);
  const settlements = store.all('offlineMerchantSettlements').filter(r => owned(r) && selected(r)).sort((a, b) => Date.parse(b.redeemedAt) - Date.parse(a.redeemedAt));
  const withdrawals = store.all('offlineMerchantWithdrawals').filter(r => owned(r) && selected(r)).map(withdrawalView);
  const ledger = store.all('offlineMerchantLedger').filter(r => owned(r) && selected(r));
  const orders = store.all('offlineOrders').filter(o => selected({ ...o, book: o.paymentReceipt?.source === 'local-cash-record' ? 'simulation' : 'live' }) && (isAdmin || o.merchantSettlement?.ownerMemberId === actor.subject)).map(o => ({ id: o.id, storeId: o.storeId, storeName: o.storeName, productName: o.productName, quantity: o.quantity, totalCents: o.totalCents, cashCents: o.cashCents, electronicExcludedCents: o.electronicUnits / 100, consumptionCents: o.consumptionUnits / 100, status: o.status === 'paid' && o.expiresAt && Date.parse(o.expiresAt) <= Date.now() ? 'expired' : o.status, createdAt: o.createdAt, paidAt: o.paidAt, redeemedAt: o.redeemedAt }));
  return { settings: settlementSettings(store), provider: offlinePaymentStatus(), stores, accounts: accounts.filter(selected).map(a => ({ ...a, bookName: bookName(a.book) })), orders, settlements, withdrawals, ledger, localCashNotice: '本地现金调试单只进入演示账，不得真实打款；现金渠道款不计入可提现余额' };
}
