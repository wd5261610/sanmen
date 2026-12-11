/**
 * 币种登记表：币种键 → 会员记录上的余额字段 + 中文名。
 *
 * 单独拆一个模块，是为了让「会员记账」和「公司总账户记账」都能引用同一份定义，
 * 又不产生循环依赖 —— platform-accounts 与 company-account 互相 import 会拿到未初始化的绑定。
 *
 * 2026-11-30 曾开过两个「专用科目」，当天晚上**拉新专项券已整体下线**：
 *
 *   ~~currency_growth 拉新专项券~~：已删除。首批 20000 恢复为普通抵扣券（currency_cny），
 *                   既能买商品、也能给下级发邀请赠券 —— 就是它作为「抵扣券」本来的用法。
 *                   删除后 accountKeys 由 8 项回到 7 项，后台对账与流水随登记表自动收敛。
 *   currency_accel  加速积分：**保留**。不建日释放计划，不会像算力积分那样每天掉成抵扣券；
 *                   唯一出口是下级订单履约时的直推加速（1 分 = 1 元消费券）。
 *
 * 为什么单开科目而不是复用现有桶：postAccountExact 按本表取字段，加一项后
 * 余额校验、流水、总账号镜像、后台对账全部自动生效，记账核心一行都不用改；
 * 而复用桶会破坏「易货桶 + 通用桶 = 抵扣券总额」的不变式，或让日释放把专用积分当普通积分花掉
 * （日释放的可用额是按 reportingPoints 总余额算的，混放必然被别的订单的计划吃走）。
 */
export const accounts = {
  currency_bdjf: ['reportingPoints', '算力积分'],
  currency_accel: ['accelPoints', '加速积分'],
  currency_cny: ['electronic', '抵扣券'],
  currency_lmt: ['quota', '消费积分'],
  currency_xfq: ['consumption', '消费券'],
  money: ['merchantWallet', '商家余额'],
  points: ['points', '积分']
};

export const accountKeys = Object.keys(accounts);
export const accountLabel = key => accounts[key]?.[1] || key;

/** 专用科目：不能用于任何商品支付，只服务于各自唯一的业务出口（拉新专项券已下线，只剩加速积分） */
export const dedicatedCurrencies = ['currency_accel'];
/** 可用于商品支付的科目（收银台与下单校验只认这两个） */
export const spendableCurrencies = ['currency_cny', 'currency_xfq'];
/** 科目数量随登记表变化，后台文案不要写死「六科目」 */
export const accountCount = accountKeys.length;
