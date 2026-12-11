/**
 * 商家入驻中心（多店经营的后台侧）
 *
 * 背景：EDI（在线数据处理与交易处理业务）资质未办下来之前，小程序端不开放自助入驻，
 * 全部由平台管理人员在总后台代为录入、审核、签协议、登记保证金、建店与开号。
 * 等资质下来，前端入口直接复用本模块的 createApplication / submitApplication 即可。
 *
 * 一条完整的入驻链（状态机）：
 *   draft 录入中 → submitted 待审核 → approved 审核通过（可签协议）
 *   → agreement_signed 已签协议（可缴保证金）→ deposit_paid 已缴保证金（可开通）
 *   → active 经营中；旁支：rejected 已驳回 / suspended 已暂停 / exited 已退出
 *
 * 三条硬约束：
 *   1. 保证金是**线下对公转账**，这里只登记台账（金额、银行流水号、到账日），
 *      不动会员账户、不进平台资金流水，避免与「二清」链路混在一起。
 *   2. 建店受经营模式约束：自营模式下新店一律建成 hidden，只记录不营业；
 *      切到多商家模式后由 resume 动作恢复 normal。这样提审合规不被破坏。
 *   3. 分账只做**台账**（商家应结 / 平台留存），不做资金划转。实际打款走线下，
 *      与 platformSettlements 的入账口径分离，不改变既有订单资金链路。
 */
import { createHash } from 'node:crypto';
import { fail } from './domain.mjs';
import { platformMainShopId, isSelfOperated } from './business-model.mjs';
import { barterArea, areaLabel } from './consumption-rules.mjs';
import { ensureBarterMerchant, barterRule } from './barter.mjs';

export const applicationsKind = 'merchantApplications';
export const qualificationsKind = 'merchantQualifications';
export const depositLogsKind = 'merchantDepositLogs';
export const settlementsKind = 'merchantSettlements';
export const onboardingRuleKey = 'merchantOnboarding';

export const applicationStatusLabels = {
  draft: '录入中',
  submitted: '待审核',
  approved: '待签协议',
  rejected: '已驳回',
  agreement_signed: '待缴保证金',
  deposit_paid: '待开通',
  active: '经营中',
  suspended: '已暂停',
  exited: '已退出'
};

/** 状态推进顺序：用于「下一步该做什么」的提示与权限判断 */
const editableStatuses = new Set(['draft', 'submitted', 'rejected']);
const liveStatuses = new Set(['approved', 'agreement_signed', 'deposit_paid', 'active', 'suspended']);

export const qualificationTypeLabels = {
  license: '营业执照',
  food: '食品经营许可证',
  health: '卫生/健康证',
  brand: '品牌授权书',
  import: '进口报关/检验检疫',
  other: '其他资质'
};

export const merchantTypeLabels = { company: '企业', individual: '个体工商户', personal: '自然人' };
export const settlementStatusLabels = { pending: '待结算', settled: '已结算', reversed: '已冲回' };
export const depositDirectionLabels = { in: '缴纳', refund: '退还', deduct: '扣抵' };

/**
 * 结算账户（打款用的银行卡 / 对公账户）。
 *
 * 用途有两个，都必须落到具体账户上：
 *   1. 分账结算：订单完成后按商家留成打款，钱打到这个账户；
 *   2. 保证金退还：商家退出时按台账余额原路退回这个账户。
 *
 * 因此它是**开通前必须齐全**的信息，与「收款通道」（微信商户号）是两件事：
 * 收款通道决定顾客的钱怎么进来，结算账户决定商家的钱怎么出去。
 */
export const bankAccountTypeLabels = { corporate: '对公账户', personal: '对私账户' };

/** 默认规则：保证金 0 表示不强制；分账默认商家 95% / 平台 5%；T+7 结算 */
export const DEFAULT_RULE = Object.freeze({
  depositRequired: false,
  depositCents: 0,
  merchantBps: 9500,
  platformBps: 500,
  settleCycleDays: 7,
  qualifyWarnDays: 30,
  agreementVersion: 'v1',
  version: 0
});

/**
 * 入驻协议模板。版本号会写进签署快照，改动历史协议时必须新增版本，不能覆盖旧版，
 * 否则已签的商家拿到的就是「新条款 + 旧签署时间」，出纠纷说不清。
 */
export const agreementTemplates = {
  v1: {
    title: '渔洲易选平台商家入驻协议',
    version: 'v1',
    effective: '2026-11-01',
    sections: [
      { heading: '一、合作方式', body: '商家以自主经营方式入驻平台，商品由商家自行定价、自行发货并承担售后责任。平台提供店铺、交易、支付与流量支持，不买断商品、不承担商家的经营亏损。' },
      { heading: '二、资质与合规', body: '商家须提供真实、有效的营业执照及经营所需的许可资质，并对资质有效期负责。资质到期前须主动提交续期材料；逾期未续期的，平台有权暂停店铺直至补齐。' },
      { heading: '三、保证金', body: '按平台当期规则缴纳保证金，用于担保商品质量、发货时效与售后履约。保证金为线下对公转账，平台登记到账台账。合作终止且无未了结争议时，未扣抵部分按原路退还。' },
      { heading: '四、货款结算', body: '订单完成且售后期届满后按约定比例结算，平台留存部分作为技术服务费。结算周期、分账比例以平台当期设置为准，调整只影响调整之后发生的订单。' },
      { heading: '五、商品与价格', body: '商家不得销售法律法规禁止或限制的商品，不得虚假宣传、不得以次充好。平台发现违规可立即下架商品并视情节暂停店铺。' },
      { heading: '六、售后与责任', body: '商家须按平台规则处理退换货与退款。因商品质量、发货延误产生的赔付由商家承担；平台先行垫付的，有权从保证金或应结货款中扣回。' },
      { heading: '七、数据与客户', body: '交易数据由平台统一保存。商家不得将平台客户信息用于本店铺经营以外的用途，不得引导客户绕开平台交易。' },
      { heading: '八、协议变更与终止', body: '平台调整本协议条款时，以新版本重新签署为准。任一方可提前 30 日书面通知终止合作；终止后商家须完成在途订单与售后，平台按第四条完成最终结算。' }
    ]
  }
};

const iso = time => new Date(time).toISOString();
const nowIso = () => new Date().toISOString();
const yuan = centsValue => (Number(centsValue || 0) / 100).toFixed(2);
const toCents = (value, label) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100000000) fail((label || '金额') + '超出范围');
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) fail((label || '金额') + '最多两位小数');
  return Math.round(n * 100);
};
const text = (value, label, min = 0, max = 200) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < min) fail('请填写' + label);
  if (s.length > max) fail(label + '过长（最多 ' + max + ' 字）');
  return s;
};
const optionalText = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/* -------------------------- 结算账户工具 ---------------------------- */

const accountDigits = value => String(value ?? '').replace(/[\s-]/g, '');

/** 账号脱敏：前 4 后 4，中间打码。短号只露后 4 位。 */
export function maskAccountNo(value) {
  const digits = accountDigits(value);
  if (!digits) return '';
  if (digits.length <= 8) return '****' + digits.slice(-4);
  return digits.slice(0, 4) + ' **** **** ' + digits.slice(-4);
}

const hasKey = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);

/**
 * 归一化结算账户。三条规则：
 *   1. 未传的字段保持原值（详情页可以只改一项）；
 *   2. 账号传空串表示「不改」，传 `****` 打头的脱敏串同样视为不改——
 *      前端回填的一定是脱敏值，绝不能因为回填就把完整账号覆盖成星号；
 *   3. 账号一旦改动，`verified` 自动回落为未核验，需重新走打款验证。
 */
function normalizeBankAccount(input = {}, existing = null, meta = {}) {
  const old = existing || {};
  const next = {
    accountType: old.accountType || 'corporate',
    accountName: old.accountName || '',
    bankName: old.bankName || '',
    branchName: old.branchName || '',
    accountNo: old.accountNo || '',
    note: old.note || '',
    verified: Boolean(old.verified),
    verifiedAt: old.verifiedAt || '',
    updatedAt: old.updatedAt || '',
    updatedBy: old.updatedBy || ''
  };

  if (hasKey(input, 'accountType') && input.accountType) {
    if (!bankAccountTypeLabels[input.accountType]) fail('账户类型只能是「对公」或「对私」');
    next.accountType = input.accountType;
  }
  if (hasKey(input, 'accountName')) next.accountName = optionalText(input.accountName, 60);
  if (hasKey(input, 'bankName')) next.bankName = optionalText(input.bankName, 60);
  if (hasKey(input, 'branchName')) next.branchName = optionalText(input.branchName, 80);
  if (hasKey(input, 'note')) next.note = optionalText(input.note, 200);

  if (hasKey(input, 'accountNo')) {
    const raw = String(input.accountNo ?? '').trim();
    const digits = accountDigits(raw);
    if (raw.includes('*') || (digits && digits === old.accountNo && raw !== digits)) {
      // 回填的脱敏值：后四位对得上就当没改，对不上说明前端串了数据，直接拒绝
      if (!old.accountNo || digits.replace(/\D/g, '').slice(-4) !== old.accountNo.slice(-4)) {
        fail('银行账号请重新完整输入（不接受脱敏号码）');
      }
    } else if (digits) {
      if (!/^\d{8,32}$/.test(digits)) fail('银行账号需为 8–32 位数字');
      if (digits !== old.accountNo) {
        next.accountNo = digits;
        next.verified = false;   // 换号必须重新核验，避免打款打到旧账户
        next.verifiedAt = '';
      }
    }
    // 空串 = 不改（详情页留空表示保持原账号）；确实要清空请显式传 clearAccount
  }
  if (input.clearAccount === true) {
    next.accountNo = '';
    next.verified = false;
    next.verifiedAt = '';
  }

  if (next.accountName.length > 60) fail('账户户名过长');
  if (next.accountType === 'corporate' && next.accountName && meta.merchantName && next.accountName !== meta.merchantName) {
    // 不硬拦（企业可能用集团/关联公司账户），但记下来供审核判断
    next.nameMismatch = true;
  } else {
    next.nameMismatch = false;
  }

  if (hasKey(input, 'verified') && next.accountNo) {
    const wanted = input.verified === true || input.verified === '1' || input.verified === 'true';
    next.verified = wanted;
    next.verifiedAt = wanted ? (old.verifiedAt || (meta.now ? iso(meta.now) : nowIso())) : '';
  }

  next.updatedAt = meta.now ? iso(meta.now) : nowIso();
  next.updatedBy = meta.actor || '';
  return next;
}

/** 面向界面的脱敏视图：不含完整账号，只留后四位与缺口提示。 */
export function bankAccountView(account) {
  const a = account || {};
  const missing = [];
  if (!a.accountName) missing.push('账户户名');
  if (!a.bankName) missing.push('开户银行');
  if (!a.accountNo) missing.push('银行账号');
  return {
    accountType: a.accountType || 'corporate',
    accountTypeLabel: bankAccountTypeLabels[a.accountType || 'corporate'] || '',
    accountName: a.accountName || '',
    bankName: a.bankName || '',
    branchName: a.branchName || '',
    accountNoMasked: maskAccountNo(a.accountNo),
    accountNoTail: String(a.accountNo || '').slice(-4),
    hasAccountNo: Boolean(a.accountNo),
    verified: Boolean(a.verified),
    verifiedAt: a.verifiedAt || '',
    note: a.note || '',
    updatedAt: a.updatedAt || '',
    updatedBy: a.updatedBy || '',
    nameMismatch: Boolean(a.nameMismatch),
    complete: missing.length === 0,
    missing
  };
}

const memberRow = (store, id, label) => {
  const member = id ? store.get('members', String(id)) : null;
  if (!member) fail('请选择' + label + '（须为已注册会员）', 400);
  if (member.status !== 'normal') fail(label + '会员已停用', 409);
  return member;
};

/* ------------------------------- 规则 ------------------------------- */

export function onboardingRule(store) {
  const row = store.setting(onboardingRuleKey);
  if (!row || typeof row !== 'object') return { ...DEFAULT_RULE };
  return { ...DEFAULT_RULE, ...row };
}

export function saveOnboardingRule(store, input, actor) {
  const old = onboardingRule(store);
  const merchantBps = Number(input.merchantPercent) * 100;
  const platformBps = 10000 - merchantBps;
  if (!Number.isInteger(merchantBps) || merchantBps < 0 || merchantBps > 10000) fail('商家分成比例须在 0–100% 之间');
  const settleCycleDays = Number(input.settleCycleDays);
  if (!Number.isInteger(settleCycleDays) || settleCycleDays < 0 || settleCycleDays > 180) fail('结算周期须为 0–180 天');
  const qualifyWarnDays = Number(input.qualifyWarnDays);
  if (!Number.isInteger(qualifyWarnDays) || qualifyWarnDays < 1 || qualifyWarnDays > 180) fail('资质提醒天数须为 1–180 天');
  const agreementVersion = optionalText(input.agreementVersion, 20) || old.agreementVersion;
  if (!agreementTemplates[agreementVersion]) fail('协议版本不存在：' + agreementVersion);
  const depositRequired = Boolean(input.depositRequired);
  const depositCents = toCents(input.depositYuan || 0, '保证金金额');
  if (depositRequired && depositCents <= 0) fail('启用保证金时金额必须大于 0');
  return store.transaction(() => {
    const row = {
      depositRequired, depositCents, merchantBps, platformBps, settleCycleDays, qualifyWarnDays, agreementVersion,
      version: Number(old.version || 0) + 1, updatedBy: actor?.subject || '', updatedAt: nowIso()
    };
    store.setting(onboardingRuleKey, row);
    store.audit(actor?.subject || 'admin', '更新商家入驻规则：商家分成 ' + (merchantBps / 100) + '%、保证金 ' + yuan(depositCents) + ' 元', onboardingRuleKey);
    return row;
  });
}

/* ----------------------------- 资质状态 ----------------------------- */

/** 有 expiresAt 就按日期算；没有就当长期有效（返回 none，不提醒） */
export function qualificationState(row, warnDays = DEFAULT_RULE.qualifyWarnDays, now = Date.now()) {
  if (!row?.expiresAt) return { state: 'none', daysLeft: null };
  const end = Date.parse(row.expiresAt + (String(row.expiresAt).length <= 10 ? 'T23:59:59+08:00' : ''));
  if (!Number.isFinite(end)) return { state: 'unknown', daysLeft: null };
  const daysLeft = Math.floor((end - now) / 86400000);
  if (daysLeft < 0) return { state: 'expired', daysLeft };
  if (daysLeft <= warnDays) return { state: 'expiring', daysLeft };
  return { state: 'valid', daysLeft };
}

/* ----------------------------- 申请主体 ----------------------------- */

function applicationRow(store, id) {
  const row = store.get(applicationsKind, id);
  if (!row) fail('入驻申请不存在', 404);
  return row;
}

function assertLicenseFree(store, licenseNo, exceptId) {
  const clash = store.all(applicationsKind).find(row => row.id !== exceptId && row.licenseNo === licenseNo && !['exited', 'rejected'].includes(row.status));
  if (clash) fail('该营业执照已存在入驻申请（' + clash.merchantName + ' · ' + (applicationStatusLabels[clash.status] || clash.status) + '）', 409);
}

function assertUsernameFree(store, username) {
  if (store.identity(username)) fail('后台账号 ' + username + ' 已存在，请换一个', 409);
}

/** 录入入驻申请。默认存为 draft；传 submit=true 直接进入待审核。 */
export function createApplication(store, input, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const merchantName = text(input.merchantName, '商家名称', 2, 60);
    const licenseNo = text(input.licenseNo, '营业执照号 / 统一社会信用代码', 4, 40).toUpperCase();
    const owner = memberRow(store, input.ownerMemberId, '商家负责人');
    assertLicenseFree(store, licenseNo, '');
    const rule = onboardingRule(store);
    const status = input.submit ? 'submitted' : 'draft';
    const at = iso(now);
    const row = store.put(applicationsKind, store.id('ma-'), {
      merchantName,
      merchantType: ['company', 'individual', 'personal'].includes(input.merchantType) ? input.merchantType : 'company',
      licenseNo,
      legalPerson: text(input.legalPerson, '法定代表人', 1, 40),
      legalIdNo: optionalText(input.legalIdNo, 40),
      businessScope: optionalText(input.businessScope, 300),
      contact: text(input.contact, '联系人', 1, 40),
      phone: text(input.phone, '联系电话', 6, 30),
      email: optionalText(input.email, 80),
      address: text(input.address, '经营地址', 2, 200),
      categoryIds: Array.isArray(input.categoryIds) ? input.categoryIds.filter(id => typeof id === 'string').slice(0, 20) : [],
      ownerMemberId: owner.id,
      ownerMemberName: owner.name || owner.memberId || '',
      tenantId: owner.tenantId || 'local-platform',
      shopId: '',
      accountUsername: '',
      status,
      submittedAt: status === 'submitted' ? at : '',
      approvedAt: '',
      activatedAt: '',
      reviewer: '',
      reviewedAt: '',
      reviewNote: '',
      agreement: null,
      deposit: { requiredCents: rule.depositCents, paidCents: 0, refundedCents: 0, deductedCents: 0 },
      bankAccount: normalizeBankAccount(input.bankAccount || {}, null, { merchantName, actor: actor?.subject || '', now }),
      payment: { mode: 'platform', subMchId: '', merchantNo: '', boundAt: '', verified: false, note: '' },
      decoration: { template: 'default', themeColor: '#c0392b', banner: '', status: 'pending', updatedAt: '' },
      settlement: { merchantBps: rule.merchantBps, platformBps: rule.platformBps, cycleDays: rule.settleCycleDays },
      note: optionalText(input.note, 1000),
      createdBy: actor?.subject || '',
      createdAt: at
    });
    store.audit(actor?.subject || 'admin', '录入商家入驻申请：' + merchantName, row.id);
    return applicationView(store, row);
  });
}

/**
 * 修改主体资料。已进入审核流程后只允许改联系方式（联系人 / 电话 / 邮箱）与备注，避免审核对象被偷换。
 *
 * 已开通（active）与已暂停（suspended）的商家同样只放行联系方式：法人换手机号是常见经营行为，
 * 锁死主体字段即可，不必逼着平台去改库。主体字段在这个状态下会被静默忽略（不进 editableStatuses 分支）。
 */
export function updateApplication(store, id, input, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    const contactOnly = old.status === 'active' || old.status === 'suspended';
    if (!contactOnly && !editableStatuses.has(old.status) && old.status !== 'approved') {
      fail('当前状态不能修改主体资料：' + (applicationStatusLabels[old.status] || old.status), 409);
    }
    if (input.version !== undefined && Number(input.version) !== old.version) fail('资料已被另一窗口修改，请刷新后重试', 409);
    const next = { ...old };
    if (editableStatuses.has(old.status)) {
      next.merchantName = text(input.merchantName ?? old.merchantName, '商家名称', 2, 60);
      next.licenseNo = text(input.licenseNo ?? old.licenseNo, '营业执照号', 4, 40).toUpperCase();
      assertLicenseFree(store, next.licenseNo, id);
      next.legalPerson = text(input.legalPerson ?? old.legalPerson, '法定代表人', 1, 40);
      next.address = text(input.address ?? old.address, '经营地址', 2, 200);
      if (input.ownerMemberId && input.ownerMemberId !== old.ownerMemberId) {
        const owner = memberRow(store, input.ownerMemberId, '商家负责人');
        next.ownerMemberId = owner.id;
        next.ownerMemberName = owner.name || owner.memberId || '';
        next.tenantId = owner.tenantId || old.tenantId;
      }
      next.merchantType = ['company', 'individual', 'personal'].includes(input.merchantType) ? input.merchantType : old.merchantType;
      next.legalIdNo = optionalText(input.legalIdNo ?? old.legalIdNo, 40);
      next.businessScope = optionalText(input.businessScope ?? old.businessScope, 300);
      if (Array.isArray(input.categoryIds)) next.categoryIds = input.categoryIds.filter(v => typeof v === 'string').slice(0, 20);
      if (input.bankAccount && typeof input.bankAccount === 'object') {
        next.bankAccount = normalizeBankAccount(input.bankAccount, old.bankAccount, { merchantName: next.merchantName, actor: actor?.subject || '', now });
      }
    }
    next.contact = text(input.contact ?? old.contact, '联系人', 1, 40);
    next.phone = text(input.phone ?? old.phone, '联系电话', 6, 30);
    next.email = optionalText(input.email ?? old.email, 80);
    next.note = optionalText(input.note ?? old.note, 1000);
    next.updatedBy = actor?.subject || '';
    store.put(applicationsKind, id, next, old.version);
    store.audit(actor?.subject || 'admin', '修改商家入驻资料：' + next.merchantName, id);
    return applicationView(store, applicationRow(store, id));
  });
}

export function submitApplication(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (old.status === 'submitted') return applicationView(store, old);
    if (!['draft', 'rejected'].includes(old.status)) fail('当前状态不能提交审核：' + (applicationStatusLabels[old.status] || old.status), 409);
    const qualifications = store.all(qualificationsKind).filter(row => row.applicationId === id);
    if (!qualifications.some(row => row.type === 'license')) fail('请先录入营业执照资质再提交审核');
    const row = store.put(applicationsKind, id, { ...old, status: 'submitted', submittedAt: iso(now), reviewNote: '', reviewer: '', reviewedAt: '' });
    store.audit(actor?.subject || 'admin', '提交商家入驻审核：' + row.merchantName, id);
    return applicationView(store, row);
  });
}

/** 审核：通过后进入「待签协议」；驳回可重新提交。 */
export function reviewApplication(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (old.status !== 'submitted') fail('只有「待审核」的申请可以审核', 409);
    const decision = input.decision === 'reject' ? 'reject' : 'approve';
    const note = text(input.note, decision === 'reject' ? '驳回原因' : '审核意见', decision === 'reject' ? 2 : 0, 500);
    const rule = onboardingRule(store);
    const row = store.put(applicationsKind, id, {
      ...old,
      status: decision === 'approve' ? 'approved' : 'rejected',
      reviewer: actor?.subject || '',
      reviewedAt: iso(now),
      reviewNote: note,
      approvedAt: decision === 'approve' ? iso(now) : '',
      // 保证金要求按审核时的规则快照，之后规则调整不影响已经批准的这笔
      deposit: { ...old.deposit, requiredCents: rule.depositCents },
      settlement: { merchantBps: rule.merchantBps, platformBps: rule.platformBps, cycleDays: rule.settleCycleDays }
    });
    store.audit(actor?.subject || 'admin', (decision === 'approve' ? '审核通过' : '驳回') + '商家入驻：' + row.merchantName, id);
    return applicationView(store, row);
  });
}

/** 签署入驻协议：保存条款快照 + 指纹，之后改模板不影响已签记录。 */
export function signAgreement(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (!['approved', 'agreement_signed'].includes(old.status)) fail('只有「待签协议」的申请可以登记签署', 409);
    const version = optionalText(input.version, 20) || onboardingRule(store).agreementVersion;
    const template = agreementTemplates[version];
    if (!template) fail('协议版本不存在：' + version);
    const signedBy = text(input.signedBy, '签署人', 1, 40);
    const snapshot = { title: template.title, version, effective: template.effective, sections: template.sections };
    const digest = createDigest(snapshot);
    const at = iso(now);
    const row = store.put(applicationsKind, id, {
      ...old,
      status: 'agreement_signed',
      agreement: {
        version, title: template.title, signedBy,
        signedAt: at, digest,
        fileNo: optionalText(input.fileNo, 60),
        note: optionalText(input.note, 500),
        snapshot
      }
    });
    store.audit(actor?.subject || 'admin', '登记入驻协议签署：' + row.merchantName + '（' + template.title + ' ' + version + '）', id);
    return applicationView(store, row);
  });
}

function createDigest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/* ----------------------------- 保证金 ------------------------------ */

export function depositSummary(store, applicationId) {
  const rows = store.all(depositLogsKind).filter(row => row.applicationId === applicationId);
  const paidCents = rows.filter(row => row.direction === 'in').reduce((n, row) => n + Number(row.amountCents || 0), 0);
  const refundedCents = rows.filter(row => row.direction === 'refund').reduce((n, row) => n + Number(row.amountCents || 0), 0);
  const deductedCents = rows.filter(row => row.direction === 'deduct').reduce((n, row) => n + Number(row.amountCents || 0), 0);
  return { paidCents, refundedCents, deductedCents, balanceCents: paidCents - refundedCents - deductedCents, rows };
}

/** 登记保证金到账（线下对公转账）。可分批缴，累计达到应缴额才放行开通。 */
export function registerDeposit(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (!liveStatuses.has(old.status)) fail('当前状态不能登记保证金', 409);
    const amountCents = toCents(input.amountYuan, '保证金金额');
    if (amountCents <= 0) fail('保证金金额必须大于 0');
    const voucherNo = text(input.voucherNo, '银行流水号', 4, 60);
    if (store.all(depositLogsKind).some(row => row.voucherNo && row.voucherNo === voucherNo)) fail('该银行流水号已登记过', 409);
    const summary = depositSummary(store, id);
    const required = Number(old.deposit?.requiredCents || 0);
    // 按「可用余额」判断，而不是累计缴纳额：退回过再补缴属于正常业务（例如退出后重新入驻）
    if (required > 0 && summary.balanceCents + amountCents > required) fail('累计缴纳将超过应缴保证金 ' + yuan(required) + ' 元（当前可用 ' + yuan(summary.balanceCents) + ' 元）');
    const at = iso(now);
    store.put(depositLogsKind, store.id('md-'), {
      applicationId: id, shopId: old.shopId || '', merchantName: old.merchantName,
      direction: 'in', amountCents,
      voucherNo, bankName: optionalText(input.bankName, 60),
      paidAt: optionalText(input.paidAt, 20) || at.slice(0, 10),
      note: optionalText(input.note, 300), actor: actor?.subject || '', createdAt: at
    });
    const paidCents = summary.paidCents + amountCents;
    const balanceCents = summary.balanceCents + amountCents;
    const status = old.status === 'deposit_paid' || (required === 0 || balanceCents >= required) ? 'deposit_paid' : old.status;
    const row = store.put(applicationsKind, id, { ...old, status, deposit: { ...old.deposit, requiredCents: required, paidCents } });
    store.audit(actor?.subject || 'admin', '登记保证金到账 ' + yuan(amountCents) + ' 元（流水 ' + voucherNo + '）：' + old.merchantName, id);
    return applicationView(store, row);
  });
}

/** 扣抵（售后赔付、平台垫付扣回）与退还。两者都会减少可用保证金。 */
export function adjustDeposit(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    const direction = input.direction === 'refund' ? 'refund' : input.direction === 'deduct' ? 'deduct' : '';
    if (!direction) fail('请选择扣抵或退还');
    const amountCents = toCents(input.amountYuan, '金额');
    if (amountCents <= 0) fail('金额必须大于 0');
    const summary = depositSummary(store, id);
    if (summary.balanceCents < amountCents) fail('可用保证金不足（当前 ' + yuan(summary.balanceCents) + ' 元）', 409);
    const reason = text(input.note, direction === 'refund' ? '退还原因' : '扣抵原因', 2, 300);
    const at = iso(now);
    store.put(depositLogsKind, store.id('md-'), {
      applicationId: id, shopId: old.shopId || '', merchantName: old.merchantName,
      direction, amountCents,
      voucherNo: optionalText(input.voucherNo, 60), bankName: optionalText(input.bankName, 60),
      paidAt: optionalText(input.paidAt, 20) || at.slice(0, 10),
      note: reason, actor: actor?.subject || '', createdAt: at
    });
    const next = {
      ...old.deposit,
      paidCents: summary.paidCents,
      refundedCents: direction === 'refund' ? summary.refundedCents + amountCents : summary.refundedCents,
      deductedCents: direction === 'deduct' ? summary.deductedCents + amountCents : summary.deductedCents
    };
    const row = store.put(applicationsKind, id, { ...old, deposit: next });
    store.audit(actor?.subject || 'admin', (direction === 'refund' ? '退还' : '扣抵') + '保证金 ' + yuan(amountCents) + ' 元：' + old.merchantName, id);
    return applicationView(store, row);
  });
}

/* --------------------------- 建店与开通 ---------------------------- */

/**
 * 开通：建店铺 + 开商家后台账号。
 * 自营模式下店铺建成 hidden —— 记录完整，但不进入营业状态，也不会触发提审拦截。
 */
export function activateMerchant(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (old.status === 'active') fail('该商家已开通', 409);
    const ready = ['deposit_paid', 'agreement_signed', 'approved'].includes(old.status);
    if (!ready) fail('请先完成审核、签协议与保证金登记', 409);
    const required = Number(old.deposit?.requiredCents || 0);
    const summary = depositSummary(store, id);
    if (required > 0 && summary.balanceCents < required) fail('保证金未缴足（应缴 ' + yuan(required) + '，可用 ' + yuan(summary.balanceCents) + '）', 409);
    if (!old.agreement) fail('请先登记入驻协议签署', 409);
    // 结算账户是开业的前提：没有账户，分账结不出去、保证金退不回来
    const bank = bankAccountView(old.bankAccount);
    if (!bank.complete) fail('请先录入结算账户（缺 ' + bank.missing.join('、') + '），否则无法给商家结算与退保证金', 409);

    const at = iso(now);
    const shopname = text(input.shopname || old.merchantName, '店铺名称', 2, 40);
    const selfOperated = isSelfOperated(store);
    const shopStatus = selfOperated ? 'hidden' : 'normal';

    // 店铺：已有就更新名称与店主，没有就新建
    let shopId = old.shopId;
    const decoration = old.decoration || { template: 'default', themeColor: '#c0392b', banner: '', status: 'pending', updatedAt: '' };
    const payment = old.payment || { mode: 'platform', subMchId: '', merchantNo: '', boundAt: '', verified: false, note: '' };
    const settleAccount = old.bankAccount || null;
    if (shopId && store.get('platformShops', shopId)) {
      const shop = store.get('platformShops', shopId);
      store.put('platformShops', shopId, { ...shop, shopname, ownerId: old.ownerMemberId, status: shopStatus, decoration, payment, settleAccount });
    } else {
      shopId = store.id('shop-');
      store.put('platformShops', shopId, {
        shopname, ownerId: old.ownerMemberId, tenantId: old.tenantId,
        status: shopStatus, source: 'merchant-onboarding', applicationId: id,
        decoration, payment, settleAccount,
        createdAt: at
      });
    }

    // 后台账号：商家管理员，绑定到这家店
    let accountUsername = old.accountUsername;
    if (input.username) {
      accountUsername = text(input.username, '后台账号', 3, 32).toLowerCase();
      if (!/^[a-z][a-z0-9_-]{2,31}$/.test(accountUsername)) fail('账号需为 3–32 位、小写字母开头，可含数字、下划线、短横线');
      assertUsernameFree(store, accountUsername);
      const password = typeof input.password === 'string' ? input.password : '';
      if (password.length < 8 || password.length > 128) fail('密码需为 8–128 位');
      if (password.toLowerCase() === accountUsername) fail('密码不能与账号相同');
      store.saveIdentity(accountUsername, password, 'merchant', 'normal', shopId);
    } else if (accountUsername) {
      store.setIdentityShop(accountUsername, shopId);
    }
    if (!accountUsername) fail('请为商家设置一个后台账号，否则商家无法登录');

    // 易货板块的入口：开通时顺手建好易货商户档案，否则商家商品永远挂不进易货专区。
    // 这一步失败不能挡住开业（店铺、账号都还有用），只留空让平台在「易货交易」里手工补。
    let barterMerchantId = old.barterMerchantId || '';
    if (!barterMerchantId) {
      try {
        const bound = ensureBarterMerchant(store, {
          name: old.merchantName, license: old.licenseNo, contact: old.contact, phone: old.phone,
          address: old.address, memberId: old.ownerMemberId, note: '入驻商家开通时自动绑定'
        }, actor, now);
        barterMerchantId = bound.id;
        store.audit(actor?.subject || 'admin', '自动绑定易货商户：' + bound.name + '（' + bound.id + '）', id);
      } catch (error) {
        store.audit(actor?.subject || 'admin', '易货商户自动绑定失败（可在易货交易手工补）：' + (error?.message || error), id);
      }
    }

    const row = store.put(applicationsKind, id, {
      ...old,
      status: 'active',
      shopId,
      accountUsername,
      barterMerchantId,
      activatedAt: at,
      shopStatusAtActivation: shopStatus
    });
    store.audit(actor?.subject || 'admin', '开通商家店铺：' + old.merchantName + '（店铺 ' + shopId + (selfOperated ? '，自营模式下暂不营业' : '') + '）', id);
    return applicationView(store, row);
  });
}

/**
 * 某家店铺对应的易货商户档案 id。
 * 商家自建易货商品时用它兜底，避免商家随便挑一个商户把 90% 券导到别人账上；
 * 老商家（开通时还没有自动绑定）按营业执照号再兜一次。
 */
export function barterMerchantIdForShop(store, shopId) {
  if (!shopId) return '';
  const app = store.all(applicationsKind).find(row => row.shopId === shopId && row.barterMerchantId);
  if (app?.barterMerchantId && store.get('barterMerchants', app.barterMerchantId)) return app.barterMerchantId;
  const full = store.all(applicationsKind).find(row => row.shopId === shopId);
  const license = String(full?.licenseNo || '').trim().toUpperCase();
  if (!license) return '';
  const hit = store.all('barterMerchants').find(row => row.status !== 'exited' && String(row.license || '').trim().toUpperCase() === license);
  return hit?.id || '';
}

export function setMerchantStatus(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    const action = input.action;
    const reason = text(input.note, '操作原因', 2, 500);
    if (action === 'suspend') {
      if (old.status !== 'active') fail('只有经营中的商家可以暂停', 409);
      if (old.shopId) {
        const shop = store.get('platformShops', old.shopId);
        if (shop) store.put('platformShops', old.shopId, { ...shop, status: 'hidden' });
      }
      if (old.accountUsername) store.setIdentityStatus(old.accountUsername, 'disabled');
      const row = store.put(applicationsKind, id, { ...old, status: 'suspended', suspendedAt: iso(now), suspendReason: reason });
      store.audit(actor?.subject || 'admin', '暂停商家：' + old.merchantName + '（' + reason + '）', id);
      return applicationView(store, row);
    }
    if (action === 'resume') {
      if (old.status !== 'suspended') fail('只有已暂停的商家可以恢复', 409);
      const selfOperated = isSelfOperated(store);
      if (old.shopId) {
        const shop = store.get('platformShops', old.shopId);
        if (shop) store.put('platformShops', old.shopId, { ...shop, status: selfOperated ? 'hidden' : 'normal' });
      }
      if (old.accountUsername) store.setIdentityStatus(old.accountUsername, 'normal');
      const row = store.put(applicationsKind, id, { ...old, status: 'active', suspendedAt: '', suspendReason: '' });
      store.audit(actor?.subject || 'admin', '恢复商家：' + old.merchantName, id);
      return applicationView(store, row);
    }
    if (action === 'exit') {
      if (!['active', 'suspended', 'deposit_paid', 'agreement_signed'].includes(old.status)) fail('当前状态不能办理退出', 409);
      const summary = depositSummary(store, id);
      if (summary.balanceCents > 0) fail('还有 ' + yuan(summary.balanceCents) + ' 元保证金未退还，请先登记退还', 409);
      if (old.shopId) {
        const shop = store.get('platformShops', old.shopId);
        if (shop) store.put('platformShops', old.shopId, { ...shop, status: 'hidden' });
      }
      if (old.accountUsername) store.setIdentityStatus(old.accountUsername, 'disabled');
      const row = store.put(applicationsKind, id, { ...old, status: 'exited', exitedAt: iso(now), exitReason: reason });
      store.audit(actor?.subject || 'admin', '办理商家退出：' + old.merchantName + '（' + reason + '）', id);
      return applicationView(store, row);
    }
    fail('不支持的操作：' + String(action || ''));
  });
}

/* -------------------------- 装修与收款 ---------------------------- */

/**
 * 店铺装修与支付绑定（平台代为设置）。
 * 装修写 platformShops.decoration；支付写 platformShops.payment。
 * 现在全平台只有一个商户号，真实收款仍走平台；own 模式只是登记，
 * 等持牌机构分账通道接通后再切换，避免在这之前出现平台向第三方划款。
 */
export function updateShopConfig(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (!old.shopId || !store.get('platformShops', old.shopId)) fail('请先开通店铺，再配置装修与收款', 409);
    const at = iso(now);
    const next = { ...old };
    if (input.decoration) {
      const d = input.decoration;
      next.decoration = {
        template: ['default', 'seafood', 'minimal', 'market'].includes(d.template) ? d.template : (old.decoration?.template || 'default'),
        themeColor: /^#[0-9a-fA-F]{6}$/.test(String(d.themeColor || '')) ? String(d.themeColor) : (old.decoration?.themeColor || '#c0392b'),
        banner: optionalText(d.banner ?? old.decoration?.banner, 200),
        status: ['pending', 'configured', 'online'].includes(d.status) ? d.status : (old.decoration?.status || 'pending'),
        updatedAt: at
      };
    }
    if (input.payment) {
      const p = input.payment;
      const mode = p.mode === 'own' ? 'own' : 'platform';
      const merchantNo = optionalText(p.merchantNo ?? old.payment?.merchantNo, 40);
      const subMchId = optionalText(p.subMchId ?? old.payment?.subMchId, 40);
      if (mode === 'own' && !merchantNo) fail('选择自有商户号时必须填写商户号');
      next.payment = {
        mode, merchantNo, subMchId,
        boundAt: p.verified ? (old.payment?.boundAt || at) : (old.payment?.boundAt || ''),
        verified: Boolean(p.verified),
        note: optionalText(p.note ?? old.payment?.note, 300)
      };
    }
    const shop = store.get('platformShops', old.shopId);
    store.put('platformShops', old.shopId, { ...shop, decoration: next.decoration, payment: next.payment });
    const row = store.put(applicationsKind, id, next);
    store.audit(actor?.subject || 'admin', '更新店铺装修与收款配置：' + old.merchantName, id);
    return applicationView(store, row);
  });
}

/**
 * 录入 / 修改结算账户（银行卡或对公账户）。
 *
 * 单独开一个入口，而不是塞进 updateApplication，原因有两个：
 *   1. updateApplication 在「已开通」状态下会拒绝修改（防止审核对象被偷换），
 *      但商家换了开户行是正常经营行为，必须能改；
 *   2. 换账号是资金风险点，需要独立留痕 + 重置核验状态，不能混在资料修改里悄悄过。
 *
 * 同步写一份到 platformShops.settleAccount：店铺侧展示、打款、退款都读这一份，
 * 避免两处口径不一致（申请单是流程单据，店铺是经营实体）。
 */
export function saveBankAccount(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = applicationRow(store, id);
    if (old.status === 'exited') fail('已退出的商家不能修改结算账户', 409);
    const next = normalizeBankAccount(input, old.bankAccount, { merchantName: old.merchantName, actor: actor?.subject || '', now });
    const changed = Boolean(old.bankAccount?.accountNo) && old.bankAccount.accountNo !== next.accountNo;
    const row = store.put(applicationsKind, id, { ...old, bankAccount: next });
    if (row.shopId) {
      const shop = store.get('platformShops', row.shopId);
      if (shop) store.put('platformShops', row.shopId, { ...shop, settleAccount: next });
    }
    const label = next.accountNo ? maskAccountNo(next.accountNo) : '（空）';
    store.audit(actor?.subject || 'admin', (changed ? '更换结算账户' : '更新结算账户') + '：' + old.merchantName + ' ' + label, id);
    return applicationView(store, row);
  });
}

/* ------------------------------ 资质 ------------------------------- */

export function addQualification(store, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const application = applicationRow(store, input.applicationId);
    const type = qualificationTypeLabels[input.type] ? input.type : 'other';
    const name = text(input.name || qualificationTypeLabels[type], '资质名称', 1, 60);
    const number = text(input.number, '证件编号', 2, 60);
    if (store.all(qualificationsKind).some(row => row.applicationId === application.id && row.number === number)) fail('该证件编号已录入过', 409);
    const row = store.put(qualificationsKind, store.id('mq-'), {
      applicationId: application.id, shopId: application.shopId || '', merchantName: application.merchantName,
      type, name, number,
      issuer: optionalText(input.issuer, 80),
      issuedAt: optionalText(input.issuedAt, 20),
      expiresAt: optionalText(input.expiresAt, 20),
      image: optionalText(input.image, 200),
      note: optionalText(input.note, 300),
      createdBy: actor?.subject || '', createdAt: iso(now)
    });
    store.audit(actor?.subject || 'admin', '录入商家资质：' + application.merchantName + ' / ' + name, row.id);
    return row;
  });
}

export function updateQualification(store, id, input = {}, actor = {}) {
  return store.transaction(() => {
    const old = store.get(qualificationsKind, id);
    if (!old) fail('资质不存在', 404);
    const number = text(input.number ?? old.number, '证件编号', 2, 60);
    if (store.all(qualificationsKind).some(row => row.id !== id && row.applicationId === old.applicationId && row.number === number)) fail('该证件编号已录入过', 409);
    const row = store.put(qualificationsKind, id, {
      ...old,
      type: qualificationTypeLabels[input.type] ? input.type : old.type,
      name: text(input.name ?? old.name, '资质名称', 1, 60),
      number,
      issuer: optionalText(input.issuer ?? old.issuer, 80),
      issuedAt: optionalText(input.issuedAt ?? old.issuedAt, 20),
      expiresAt: optionalText(input.expiresAt ?? old.expiresAt, 20),
      image: optionalText(input.image ?? old.image, 200),
      note: optionalText(input.note ?? old.note, 300)
    });
    store.audit(actor?.subject || 'admin', '修改商家资质：' + old.merchantName + ' / ' + row.name, id);
    return row;
  });
}

export function removeQualification(store, id, actor = {}) {
  return store.transaction(() => {
    const old = store.get(qualificationsKind, id);
    if (!old) fail('资质不存在', 404);
    store.remove(qualificationsKind, id);
    store.audit(actor?.subject || 'admin', '删除商家资质：' + old.merchantName + ' / ' + old.name, id);
    return { id };
  });
}

/* ------------------------------ 视图 ------------------------------- */

function qualificationViews(store, applicationId, warnDays) {
  return store.all(qualificationsKind)
    .filter(row => row.applicationId === applicationId)
    .map(row => ({ ...row, ...qualificationState(row, warnDays) }))
    .sort((a, b) => String(a.expiresAt || '9999').localeCompare(String(b.expiresAt || '9999')));
}

/** 单条申请的可操作清单：给前端判断按钮显隐，避免前后端各写一套状态判断 */
function nextActions(row, rule) {
  const list = [];
  if (['draft', 'rejected'].includes(row.status)) list.push('submit', 'edit');
  if (row.status === 'submitted') list.push('review');
  if (row.status === 'approved') list.push('sign');
  if (['approved', 'agreement_signed'].includes(row.status)) list.push('deposit');
  if (['approved', 'agreement_signed', 'deposit_paid'].includes(row.status)) list.push('activate');
  if (row.status === 'active') list.push('suspend', 'deposit-adjust', 'settle', 'shop-config');
  if (row.status === 'suspended') list.push('resume', 'exit');
  return list;
}

export function applicationView(store, row) {
  const rule = onboardingRule(store);
  const summary = depositSummary(store, row.id);
  const qualifications = qualificationViews(store, row.id, rule.qualifyWarnDays);
  const settleRows = store.all(settlementsKind).filter(s => s.applicationId === row.id);
  const shop = row.shopId ? store.get('platformShops', row.shopId) : null;
  const alerts = [];
  if (row.status === 'active' && qualifications.some(q => q.state === 'expired')) alerts.push('有资质已过期，需尽快补齐');
  if (row.status === 'active' && qualifications.some(q => q.state === 'expiring')) alerts.push('有资质即将到期');
  const required = Number(row.deposit?.requiredCents || 0);
  if (required > 0 && summary.paidCents < required) alerts.push('保证金未缴足（应缴 ' + yuan(required) + '，已缴 ' + yuan(summary.paidCents) + '）');
  const bank = bankAccountView(row.bankAccount);
  if (row.status === 'active' && !bank.complete) alerts.push('结算账户未填齐，请联系平台运营补录，否则分账与保证金退还会受阻');
  if (row.status === 'active' && bank.complete && !bank.verified) alerts.push('结算账户待核验（平台会做一笔小额打款确认户名与账号）');
  return {
    ...row,
    statusLabel: applicationStatusLabels[row.status] || row.status,
    merchantTypeLabel: merchantTypeLabels[row.merchantType] || row.merchantType,
    bankAccount: bank,
    shopName: shop?.shopname || '',
    shopStatus: shop?.status || '',
    depositRequiredCents: required,
    depositPaidCents: summary.paidCents,
    depositRefundedCents: summary.refundedCents,
    depositDeductedCents: summary.deductedCents,
    depositBalanceCents: summary.balanceCents,
    depositLogs: summary.rows
      .slice()
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(item => ({ ...item, directionLabel: depositDirectionLabels[item.direction] || item.direction })),
    qualifications,
    qualificationRisk: qualifications.some(q => ['expired', 'expiring'].includes(q.state)),
    settlementTotals: {
      pendingCents: settleRows.filter(s => s.status === 'pending').reduce((n, s) => n + Number(s.merchantCents || 0), 0),
      settledCents: settleRows.filter(s => s.status === 'settled').reduce((n, s) => n + Number(s.merchantCents || 0), 0),
      platformCents: settleRows.filter(s => s.status !== 'reversed').reduce((n, s) => n + Number(s.platformCents || 0), 0),
      count: settleRows.length
    },
    alerts,
    actions: nextActions(row, rule)
  };
}

export function listApplications(store, filters = {}) {
  const rule = onboardingRule(store);
  const rows = store.all(applicationsKind)
    .filter(row => !filters.status || row.status === filters.status)
    .filter(row => !filters.alert || (() => {
      const quals = store.all(qualificationsKind).filter(q => q.applicationId === row.id);
      return quals.some(q => ['expired', 'expiring'].includes(qualificationState(q, rule.qualifyWarnDays).state));
    })())
    .filter(row => {
      const keyword = String(filters.keyword || '').trim().toLowerCase();
      if (!keyword) return true;
      return [row.merchantName, row.licenseNo, row.contact, row.phone, row.ownerMemberName]
        .some(value => String(value || '').toLowerCase().includes(keyword));
    })
    .map(row => applicationView(store, row));
  const counts = Object.fromEntries(Object.keys(applicationStatusLabels).map(key => [key, 0]));
  for (const row of store.all(applicationsKind)) counts[row.status] = (counts[row.status] || 0) + 1;
  return { rows, counts, rule, alerts: qualificationAlerts(store) };
}

/** 资质到期提醒：全平台临期与过期清单，按剩余天数升序 */
export function qualificationAlerts(store, options = {}) {
  const rule = onboardingRule(store);
  const warnDays = Number(options.warnDays || rule.qualifyWarnDays);
  const live = store.all(applicationsKind).filter(row => ['active', 'suspended', 'deposit_paid', 'agreement_signed'].includes(row.status));
  const liveIds = new Set(live.map(row => row.id));
  return store.all(qualificationsKind)
    .filter(row => liveIds.has(row.applicationId))
    .map(row => {
      const application = live.find(item => item.id === row.applicationId);
      return {
        ...row, ...qualificationState(row, warnDays),
        status: application?.status, shopId: application?.shopId || ''
      };
    })
    .filter(row => ['expired', 'expiring'].includes(row.state))
    .sort((a, b) => Number(a.daysLeft ?? 0) - Number(b.daysLeft ?? 0));
}

export function applicationDetail(store, id) {
  const row = applicationRow(store, id);
  const view = applicationView(store, row);
  return {
    ...view,
    settlementRows: store.all(settlementsKind)
      .filter(s => s.applicationId === id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 100)
      .map(s => ({ ...s, statusLabel: settlementStatusLabels[s.status] || s.status }))
  };
}

/* ------------------------------ 分账 ------------------------------- */

/**
 * 按板块算「商家应得 / 平台留存」（纯计算，不落库、不写台账）。
 *
 * 为什么单独抽出来：备货单票面要印结算金额，订单完成时的 merchantSettlements 台账
 * 也要算同一笔钱。两处各写一份，纸上印的数和后台台账迟早会对不上——商家拿着纸
 * 来对账时，我们连证据都拿不出来。所以口径只有这一份。
 *
 * 返回 kind 供调用方分流：
 *   barter   易货纯券单：钱走券账户（settleBarterOrder），这里的金额是券口径预估
 *   platform 平台自营店：全额归平台，不产生商家台账
 *   merchant 有入驻商家：按留成或让利算
 *   missing  有 shopId 但找不到入驻申请（店铺没走完入驻流程），无法分账
 */
export function merchantShareOf(store, order) {
  const totalCents = Number(order?.totalCents || 0);
  const area = String(order?.purchaseArea || order?.paymentPolicy?.area || '');
  const base = {
    area,
    areaLabel: area ? areaLabel(area) : '',
    totalCents,
    merchantCents: 0,
    platformCents: totalCents,
    bps: 0,
    application: null,
    ruleText: '',
  };
  if (!order?.shopId) return { ...base, kind: 'missing', ruleText: '无店铺归属' };

  // 易货必须排在自营判断之前：易货单的 shopId 也是平台主店，先判自营会把整单算成「全额归平台」，
  // 票面就会印成平台自营——商家收到一张「没有自己名字」的结算依据。
  if (area === barterArea) {
    const rule = barterRule(store);
    // 运费券不进 90/5/5（要拿去付快递），与 settleBarterOrder 的口径一致
    const freightCents = Math.max(0, Number(order.freightCents || 0));
    const goodsCents = Math.max(0, totalCents - freightCents);
    const merchantCents = Math.floor(goodsCents * rule.merchantBps / 10000);
    const referrerCents = Math.floor(goodsCents * rule.referrerBps / 10000);
    return {
      ...base,
      kind: 'barter',
      bps: rule.merchantBps,
      referrerBps: rule.referrerBps,
      goodsCents,
      freightCents,
      merchantCents,
      referrerCents,
      platformCents: totalCents - merchantCents - referrerCents,
      ruleText: '券分账 ' + (rule.merchantBps / 100) + '/' + (rule.referrerBps / 100) + '/' + ((10000 - rule.merchantBps - rule.referrerBps) / 100),
    };
  }
  if (order.shopId === platformMainShopId) return { ...base, kind: 'platform', ruleText: '平台自营 · 全额归平台' };
  if (order.source === 'synthetic') return { ...base, kind: 'missing', ruleText: '历史结构样本不参与分账' };

  const application = store.all(applicationsKind).find(row => row.shopId === order.shopId && ['active', 'suspended'].includes(row.status));
  if (!application) return { ...base, kind: 'missing', ruleText: '店铺未走完入驻流程，无法分账' };
  if (totalCents <= 0) return { ...base, kind: 'missing', application, ruleText: '订单金额为 0' };

  const bps = Number(application.settlement?.merchantBps ?? onboardingRule(store).merchantBps);
  let merchantCents;
  let ruleText;
  if (area === 'benefits') {
    // 让利比例在下单时已冻结在订单上（order.rebate），商品改让利不影响历史单。
    const saleCents = (order.items || []).reduce((sum, item) => sum + Math.max(0, Number(item.subtotalCents) || 0), 0);
    const rebateBps = Number(order.rebate?.bps ?? 0);
    const saleBase = saleCents > 0 ? saleCents : totalCents;
    merchantCents = Math.max(0, saleBase - Math.floor(saleBase * rebateBps / 10000));
    // 运费不参与让利，实收里要补回来
    merchantCents += Math.max(0, totalCents - saleCents);
    ruleText = '售价 − 让利 ' + (rebateBps / 100) + '%（运费不参与让利）';
  } else {
    merchantCents = Math.floor(totalCents * bps / 10000);
    ruleText = '订单总额 × ' + (bps / 100) + '%';
  }
  merchantCents = Math.min(merchantCents, totalCents);
  return {
    ...base,
    kind: 'merchant',
    bps,
    application,
    merchantCents,
    platformCents: totalCents - merchantCents,
    ruleText,
  };
}

/**
 * 订单完成时按店铺留成生成台账。重复调用幂等：同一订单只有一条未被冲回的记录。
 *
 * 各板块的「商家应得」口径见 merchantShareOf（票面与本台账共用）：
 *   - 易货专区：买家付的是 100% 抵扣券，平台没有收到现金，商家那 90% 由 settleBarterOrder
 *     以**券**入到负责人会员账户。这里必须返回 null，否则会给一笔根本没钱可打的现金台账。
 *   - 好物优选：让利是商家出的（买家券权益 + 推广池），商家实收 = 售价 − 让利；
 *     再乘 95% 会把让利重复扣一次，也会与 referralPlatformRetention 的记账对不上。
 *   - 自营专区 / 特惠套餐 / 首页礼盒 / 普通商品 / 拼团：按订单总额（含运费）乘商家留成。
 */
export function createOrderSettlement(store, order, actor = {}, now = Date.now()) {
  if (!order || !order.shopId || order.source === 'synthetic') return null;
  const share = merchantShareOf(store, order);
  if (share.kind !== 'merchant' || !share.application) return null;
  const existing = store.all(settlementsKind).find(row => row.orderId === order.id && row.status !== 'reversed');
  if (existing) return existing;
  const { totalCents, merchantCents, platformCents, bps, area, application } = share;
  const cycleDays = Number(application.settlement?.cycleDays ?? onboardingRule(store).settleCycleDays);
  const at = iso(now);
  const dueAt = iso(now + cycleDays * 86400000);
  return store.put(settlementsKind, store.id('ms-'), {
    orderId: order.id, orderNo: order.id, shopId: order.shopId,
    applicationId: application.id, merchantName: application.merchantName,
    area, areaLabel: area ? areaLabel(area) : '',
    totalCents, merchantCents, platformCents, bps, cycleDays,
    status: 'pending', dueAt, settledAt: '', note: '',
    createdAt: at, createdBy: actor?.subject || 'system'
  });
}

export function listSettlements(store, filters = {}) {
  return store.all(settlementsKind)
    .filter(row => !filters.shopId || row.shopId === filters.shopId)
    .filter(row => !filters.status || row.status === filters.status)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, Math.min(Number(filters.limit) || 200, 500))
    .map(row => ({ ...row, statusLabel: settlementStatusLabels[row.status] || row.status }));
}

export function markSettlement(store, id, input = {}, actor = {}, now = Date.now()) {
  return store.transaction(() => {
    const old = store.get(settlementsKind, id);
    if (!old) fail('分账记录不存在', 404);
    const action = input.action === 'reverse' ? 'reverse' : 'settle';
    if (action === 'settle') {
      if (old.status !== 'pending') fail('只有待结算的记录可以标记结算', 409);
      const row = store.put(settlementsKind, id, { ...old, status: 'settled', settledAt: iso(now), note: optionalText(input.note, 300), settledBy: actor?.subject || '' });
      store.audit(actor?.subject || 'admin', '标记分账已结算：' + old.orderId + ' / ' + yuan(old.merchantCents) + ' 元', id);
      return row;
    }
    if (old.status === 'reversed') fail('该记录已冲回', 409);
    const row = store.put(settlementsKind, id, { ...old, status: 'reversed', reversedAt: iso(now), note: optionalText(input.note, 300), reversedBy: actor?.subject || '' });
    store.audit(actor?.subject || 'admin', '冲回分账：' + old.orderId, id);
    return row;
  });
}

/* ---------------------------- 商家自视 ----------------------------- */

/** 商家后台用：只看自己店铺的入驻信息、资质与分账汇总 */
export function merchantSelfView(store, shopId) {
  const application = store.all(applicationsKind).find(row => row.shopId === shopId);
  const rule = onboardingRule(store);
  if (!application) {
    return { shopId, application: null, rule, alerts: [], qualifications: [], settlementTotals: { pendingCents: 0, settledCents: 0, platformCents: 0, count: 0 } };
  }
  const view = applicationView(store, application);
  return {
    shopId,
    application: view,
    rule,
    qualifications: view.qualifications,
    alerts: view.alerts,
    settlementTotals: view.settlementTotals,
    settlementRows: listSettlements(store, { shopId, limit: 50 })
  };
}
