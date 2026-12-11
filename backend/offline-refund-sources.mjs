/**
 * 门店退款凭证的 source 取值与判定（叶子模块，不 import 任何业务模块）。
 *
 * 为什么单独成文件：写入方 `offline-stores.mjs` 会牵进 `platform-accounts.mjs`，
 * 而 `platform-accounts.mjs` 又反过来依赖 `company-account.mjs`。若读取方
 * （现金台账 / 营业报表）直接 import `offline-stores.mjs`，就会形成
 * company-account → offline-stores → platform-accounts → company-account 的环。
 * 把「取值约定」抽成零依赖模块，读写双方各自引用，环就断开了。
 *
 * 写入点：`offline-stores.mjs` 的 `settleOfflineRefund(store, id, wx, actor, source)`。
 * 读取点：`company-account.mjs` 的现金台账、`business-reports.mjs` 的门店退款现金。
 */

/** 系统发起的原路退款（同步返回 / 退款回调 / 主动查询三个入口共用） */
export const offlineRefundSourceWechatAuto = 'wechat-pay-refund';
/** 后台登记「已在微信商户平台手工退款」的结果，钱同样真的退出去了 */
export const offlineRefundSourceWechatManual = 'wechat-pay-refund-manual';
/** 本地调试记账的冲回，不是真实现金流出，任何现金口径都必须排除 */
export const offlineRefundSourceLocalReversal = 'local-cash-record-reversal';
/** 纯券退款（现金为 0），不构成现金流出 */
export const offlineRefundSourceVoucher = 'platform-accounts';

/**
 * 这笔退款凭证是否代表「现金真的退出去了」。
 * 注意：门店退款**从不**写成 `'wechat-pay'` —— 那是付款凭证（paymentReceipt）的取值，
 * 曾经因为两处读取代码照着 `'wechat-pay'` 判断，导致所有门店原路退款被静默漏记。
 */
export const isOfflineWechatRefundReceipt = receipt =>
  !!receipt && (receipt.source === offlineRefundSourceWechatAuto || receipt.source === offlineRefundSourceWechatManual);
