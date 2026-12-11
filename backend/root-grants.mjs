/**
 * 总账号批量发放抵扣券（第一批会员每人 2 万，由平台出资）
 *
 * ## 为什么要有它
 * 「所有权益都从总账号发出」这条规则落地后，平台需要一次性给一批**指定名单**的会员各发一笔抵扣券
 * （首批 2 万/人）。这批人**不等于第一级会员** —— 第一级是总账号自己邀请进来的，
 * 首批名单是平台线下确认的种子用户，层级关系可能稍后才建立，所以不能靠「邀请关系」自动触达，
 * 必须有一个按名单直接发放的入口。
 *
 * ## 记账
 * 每一笔都走 postAccountExact：会员 +units，总账号由镜像分录自动 −units。
 * 所以发放完，总账号余额会变成「−(发出总量)」，恒等式照旧成立，不需要另写调账。
 *
 * ## 防重复
 * 幂等键 = (批次标签, 会员)。同一个标签下第一个人只会拿到一次，
 * 重复点「发放」或重复粘贴同一份名单都不会二次入账（返回 duplicate）。
 * 真要再发一笔，换一个标签即可 —— 这也是让人能一眼分清「发了几批」的办法。
 */
import { fail } from './domain.mjs';
import { resolveRange, timeOf } from './date-range.mjs';
import { accountUnits, accountScale } from './account-amount.mjs';
import { postAccountExact } from './platform-accounts.mjs';
import { ensureRootMember, isRootMember, rootBalances, rootMemberId, rootUnitsText } from './root-account.mjs';

export const rootGrantCurrency = 'currency_cny';
export const rootGrantCurrencyLabel = '抵扣券';
/** 单人单次发放上限：2 万是首批口径，留 5 倍余量但挡住手滑多打一个 0 */
export const rootGrantMaxYuan = 100000;
export const rootGrantBatchLimit = 500;
export const rootGrantKind = 'rootGrants';
export const rootGrantBatchKind = 'rootGrantBatches';
export const rootGrantType = 'root_grant';

const yuanText = units => (Number(units || 0) / accountScale).toFixed(2);

/** 名单解析：换行、逗号、顿号、分号、空格都当分隔符，顺手去掉「1. / 1、/ 1)」这类序号 */
export function parseGrantTokens(input) {
  const text = Array.isArray(input) ? input.join('\n') : String(input ?? '');
  const tokens = [];
  for (const line of text.split(/\r?\n/)) {
    // 序号要在整行范围内先剥掉：先按「、」切分会把「2、WF00000002」切成「2」和后半截
    const stripped = line.replace(/^[\s\-•·]*\d+\s*[.、)．:：]\s*/, '').replace(/^[\s\-•·]+/, '');
    for (const token of stripped.split(/[\s,，、;；|/]+/)) {
      const value = token.trim();
      if (value) tokens.push(value);
    }
  }
  return [...new Set(tokens)];
}

/**
 * 一个 token 对应哪个会员：先按会员 ID（内部主键）精确匹配，再按会员编号、手机号、姓名。
 * 姓名可能重名 —— 重名就报 ambiguous，让人改用编号，绝不随便挑一个发钱。
 */
export function resolveGrantMember(store, token) {
  const key = String(token || '').trim();
  if (!key) return { error: 'not-found' };
  const direct = store.get('members', key);
  if (direct) return { member: direct };
  const members = store.all('members').filter(member => member.status === 'normal');
  const lower = key.toLowerCase();
  const byNumber = members.filter(member => String(member.memberId || '').toLowerCase() === lower);
  const byPhone = members.filter(member => member.phone && String(member.phone) === key);
  const byName = members.filter(member => String(member.name || '').trim() === key);
  for (const list of [byNumber, byPhone, byName]) {
    if (list.length === 1) return { member: list[0] };
    if (list.length > 1) return { error: 'ambiguous' };
  }
  return { error: 'not-found' };
}

const normalizeLabel = value => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) fail('请填写批次标签（例如「首批 2 万」），用来区分不同批次、防止重复发放', 400);
  if (text.length > 60) fail('批次标签最多 60 个字', 400);
  return text;
};

const normalizeNote = value => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length > 200) fail('备注最多 200 个字', 400);
  return text;
};

function normalizeAmount(input) {
  const text = String(input ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) fail('发放金额须为正数，最多两位小数', 400);
  const yuan = Number(text);
  if (!(yuan > 0)) fail('发放金额必须大于 0', 400);
  if (yuan > rootGrantMaxYuan) fail('单人单次发放不能超过 ' + rootGrantMaxYuan + ' 券', 400);
  return { units: accountUnits(text), text: yuan.toFixed(2) };
}

/** 已发过的同标签记录（幂等判断用）：Map<memberId, record> */
function grantedIndex(store, label) {
  const index = new Map();
  for (const row of store.all(rootGrantKind)) {
    if (String(row.label || '') !== label) continue;
    index.set(row.memberId, row);
  }
  return index;
}

/**
 * 预检：不写库，只把每一行的判定结果、合计金额、发放后总账号余额算出来。
 * 后台的「预检」按钮和大额发放前的二次确认都读这个结果。
 */
export function planRootGrant(store, input = {}) {
  // 出资方要先存在，否则「名单里混进总账号」这条判定会退化成「找不到」
  ensureRootMember(store);
  const { units, text } = normalizeAmount(input.amountYuan);
  const label = normalizeLabel(input.label);
  const note = normalizeNote(input.note);
  const tokens = parseGrantTokens(input.members);
  if (!tokens.length) fail('请先粘贴会员名单：会员编号、手机号或会员 ID，每行一个', 400);
  if (tokens.length > rootGrantBatchLimit) fail('单批最多 ' + rootGrantBatchLimit + ' 人，请拆成多批', 400);

  const granted = grantedIndex(store, label);
  const rows = tokens.map(token => {
    const found = resolveGrantMember(store, token);
    const base = { token, memberId: '', name: '', memberNo: '', phone: '', status: 'ok', message: '' };
    if (found.error === 'not-found') return { ...base, status: 'not-found', message: '找不到这个会员（可用编号 / 手机号 / 会员 ID）' };
    if (found.error === 'ambiguous') return { ...base, status: 'ambiguous', message: '姓名重名，请改用会员编号' };
    const member = found.member;
    const row = { ...base, memberId: member.id, name: member.name || '', memberNo: member.memberId || '', phone: member.phone || '' };
    if (isRootMember(member)) return { ...row, status: 'is-root', message: '总账号本身就是出资方，不能给自己发券' };
    if (member.status !== 'normal') return { ...row, status: 'disabled', message: '会员已停用' };
    if (granted.has(member.id)) return { ...row, status: 'duplicate', message: '本批次已发过（' + yuanText(granted.get(member.id).units) + ' 券），不会重复入账' };
    return row;
  });

  const okRows = rows.filter(row => row.status === 'ok');
  const totalUnits = okRows.length * units;
  const before = rootBalances(store)[rootGrantCurrency] ?? 0;
  const after = before - totalUnits;
  return {
    applied: false,
    label, note, units, amountYuan: text,
    rows,
    okCount: okRows.length,
    skipCount: rows.length - okRows.length,
    totalUnits,
    totalYuan: yuanText(totalUnits),
    rootUnitsBefore: before,
    rootUnitsAfter: after,
    rootTextBefore: rootUnitsText(before),
    rootTextAfter: rootUnitsText(after)
  };
}

/**
 * 执行发放。dryRun=true 等同于「预检」，不写库。
 * 全部入账在一个事务里，任何一笔失败整批回滚 —— 不允许「发了一半」。
 */
export function grantRootVouchers(store, input = {}, actor = { subject: 'admin' }) {
  const plan = planRootGrant(store, input);
  if (input.dryRun) return { applied: false, ...plan };
  const okRows = plan.rows.filter(row => row.status === 'ok');
  if (!okRows.length) return { applied: false, reason: 'no-applicable', ...plan };
  const at = new Date().toISOString();
  const batchId = store.id('grant-batch-');
  const memo = plan.label + (plan.note ? ' · ' + plan.note : '');
  store.transaction(() => {
    for (const row of okRows) {
      // 会员 +units，总账号由镜像分录自动 −units：不另外调总账号，否则会被扣两次
      postAccountExact(store, row.memberId, rootGrantCurrency, plan.units, rootGrantType, batchId,
        '渔洲易选总账号发放' + rootGrantCurrencyLabel + '：' + memo, actor);
      store.put(rootGrantKind, 'root-grant-' + batchId + '-' + row.memberId, {
        batchId, label: plan.label, note: plan.note,
        memberId: row.memberId, memberName: row.name, memberNo: row.memberNo,
        currency: rootGrantCurrency, units: plan.units, scale: accountScale,
        funderId: rootMemberId, at, actor: actor.subject || ''
      });
    }
    store.put(rootGrantBatchKind, batchId, {
      label: plan.label, note: plan.note, currency: rootGrantCurrency,
      units: plan.units, unitYuan: plan.amountYuan,
      count: okRows.length, totalUnits: plan.totalUnits, totalYuan: plan.totalYuan,
      requested: plan.rows.length, skipped: plan.skipCount,
      memberIds: okRows.map(row => row.memberId),
      actor: actor.subject || '', at
    });
    store.audit(actor.subject || 'admin',
      '总账号批量发放' + rootGrantCurrencyLabel + '：' + plan.label + ' · ' + okRows.length + ' 人 × ' + plan.amountYuan + ' = ' + plan.totalYuan + ' 券',
      batchId);
  });
  const rootUnitsAfter = rootBalances(store)[rootGrantCurrency] ?? 0;
  return { applied: true, batchId, at, label: plan.label, note: plan.note, units: plan.units, amountYuan: plan.amountYuan, rows: plan.rows, okCount: okRows.length, skipCount: plan.skipCount, totalUnits: plan.totalUnits, totalYuan: plan.totalYuan, rootTextBefore: plan.rootTextBefore, rootTextAfter: rootUnitsText(rootUnitsAfter) };
}

/**
 * 后台总账号页用：最近批次 + 最近发放明细。
 *
 * 批次支持按北京时间自然日筛选（from/to 或 days），口径与流水、现金台账一致：
 *   - 默认 days = 3（近三天），days = 0 表示不限时间；
 *   - 时间戳缺失的批次保留，理由同上：留痕不能因为筛选凭空消失；
 *   - stats 里的累计人次/金额始终是全量，不随区间变（标题条写的就是「累计」）。
 */
export function rootGrantOverview(store, { limit = 20, from = '', to = '', days = 3 } = {}) {
  // 批次可能跨币种（例如「抵扣券 2 万 + 算力积分 1 万」由 script 一次发），
  // totalYuan 这时是说明文字而不是数字 —— 直接 Number() 会变成 NaN，后台会显示「NaN」。
  const numText = value => { const n = Number(value); return Number.isFinite(n) ? n.toFixed(2) : ''; };
  const { range, span, lower, upper, label } = resolveRange({ from, to, days });
  const allBatches = store.all(rootGrantBatchKind).slice()
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const inRange = allBatches.filter(row => !timeOf(row.at) || (timeOf(row.at) >= lower && timeOf(row.at) <= upper));
  const batches = inRange
    .slice(0, limit)
    .map(row => ({
      id: row.id, label: row.label, note: row.note || (Number.isFinite(Number(row.totalYuan)) ? '' : String(row.totalYuan || '')),
      unitYuan: numText(row.unitYuan),
      count: Number(row.count || 0), totalYuan: numText(row.totalYuan),
      requested: Number(row.requested || 0), skipped: Number(row.skipped || 0),
      actor: row.actor, at: row.at
    }));
  const grants = store.all(rootGrantKind)
    .slice()
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 50)
    .map(row => ({
      id: row.id, label: row.label, memberId: row.memberId, memberName: row.memberName,
      memberNo: row.memberNo, amountYuan: yuanText(row.units), at: row.at, actor: row.actor
    }));
  const totalUnits = store.all(rootGrantKind).reduce((sum, row) => sum + Number(row.units || 0), 0);
  return {
    batches, grants,
    batchTotal: inRange.length,
    batchAllTotal: allBatches.length,
    batchRange: { ...range, span },
    batchRangeLabel: label,
    stats: {
      batchCount: store.all(rootGrantBatchKind).length,
      grantCount: store.all(rootGrantKind).length,
      totalYuan: yuanText(totalUnits),
      maxYuan: rootGrantMaxYuan,
      limit: rootGrantBatchLimit,
      currencyLabel: rootGrantCurrencyLabel
    },
    rootText: rootUnitsText(rootBalances(store)[rootGrantCurrency] ?? 0)
  };
}
