/**
 * 支付构成拆分：现金 / 抵扣券 / 消费券。
 *
 * 商家后台所有涉及金额的地方（订单列表、订单详情、对账单、控制台、导出）都必须
 * 用这里的唯一口径，否则同一个订单在不同页面上会显示成两套数字。
 *
 * ## 三套数据源为什么要归一
 *   - 订单：`appliedPolicy`（付款时**实际**分摊）优先，回落到 `paymentPolicy`（下单冻结快照）。
 *     特惠套餐的消费券现在「能抵多少抵多少」，实扣额与冻结比例经常不同，只看快照会对不上账。
 *   - 对账单流水：`amount` 是**本笔流水**的金额，`paymentSource` 决定它是现金还是券。
 *     一笔混合支付订单会有两条流水（渠道实收只记现金、账户支付只记券），
 *     所以流水行不能拿订单总额去还原，否则每行都会虚增。
 *   - 单位：`*Units` 是万分之一元（1 元 = 10000 units），`/100` 得到「分」。
 *
 * ## 现金为什么不用 order.cashPayment.cashCents 倒
 * 那个字段只在「微信真到账」时才有值，线下转账、后台本地收款、历史余额单一律是 0，
 * 直接读会让商家的现金凭空消失。这里用「总额 − 券 − 立减」倒算：
 * 纯券单现金自然为 0，混合单现金与订单金额自洽，随机立减也不会被算进现金。
 */

/** 已经付过款的状态；`unpaid` / `cancelled` 没有支付构成可言。 */
const paidStates = new Set(['shipping', 'receiving', 'commenting', 'completed', 'refunded', 'group_pending', 'group_lost']);

const safeCents = value => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : 0;
};

const unitsToCents = value => Math.round(Math.max(0, safeCents(value)) / 100);

/** 对账单行有没有写自己的券字段（新旧两套命名都算）。 */
function hasOwnUnits(row) {
  return ['electronicUnits', 'voucherUnits', 'consumptionUnits', 'walletUnits', 'electronicCents', 'voucherCents', 'consumptionCents']
    .some(key => row?.[key] !== undefined && row?.[key] !== null && Number(row[key]) !== 0);
}

/**
 * 订单支付构成。
 * @returns {{paid:boolean, totalCents:number, cashCents:number, voucherCents:number,
 *            consumptionCents:number, balanceCents:number, discountCents:number}}
 *   voucherCents = 抵扣券（electronicUnits），consumptionCents = 消费券，单位都是「分」。
 */
export function paymentBreakdown(order) {
  const totalCents = Math.max(0, safeCents(order?.totalCents ?? (Number(order?.total || 0) * 100)));
  const applied = order?.appliedPolicy || order?.promotionPayment || null;
  const policy = applied || order?.paymentPolicy || {};
  const voucherCents = unitsToCents(policy.electronicUnits);
  const consumptionCents = unitsToCents(policy.consumptionUnits);
  // 历史余额（walletUnits）付款已停用，但老单还在，单列出来并入抵扣券口径展示，
  // 不能悄悄算成现金，否则退款对账会多退。
  const balanceCents = unitsToCents(policy.walletUnits);
  const discountCents = Math.max(0, safeCents(order?.randomDiscountCents));
  const paid = Boolean(applied) || paidStates.has(String(order?.state || ''));
  // 未付款的单没有任何支付构成：券只是被冻结、还没扣，算进「抵扣券」会让商家误以为已经收过券。
  if (!paid) return { paid: false, totalCents, cashCents: 0, voucherCents: 0, consumptionCents: 0, balanceCents: 0, discountCents: 0 };
  const cashCents = Math.max(0, totalCents - voucherCents - consumptionCents - balanceCents - discountCents);
  return {
    paid,
    totalCents,
    cashCents,
    voucherCents: voucherCents + balanceCents,
    consumptionCents,
    balanceCents,
    discountCents,
  };
}

/**
 * 对账单流水行支付构成。行金额只反映**这一笔**流水：
 *   - `platform-accounts`：账户扣券，按行内 units 拆抵扣券 / 消费券，现金恒 0；
 *   - 其余（渠道实收、线下转账、本地记账）：现金 = 行金额，券恒 0。
 * 负数行（退款）三项同时带符号，保证「三项之和 = 行金额」。
 *
 * 历史套餐单的账户支付流水没写 `consumptionUnits`，此时回查订单的实际分摊补齐；
 * 只补「行里一个券字段都没有」的情况，绝不覆盖行内明确记录。
 */
export function ledgerBreakdown(store, row) {
  const raw = String(row?.amount ?? '').trim();
  const negative = raw.startsWith('-');
  const amountCents = Math.round(Math.abs(Number(raw) || 0) * 100);
  const sign = negative ? -1 : 1;
  // 0 乘 -1 会得到 -0（Number 里与 0 不严格相等），前端会把它格式化成「¥ -0.00」。
  const signed = value => (value ? value * sign : 0);
  const source = String(row?.paymentSource || '');
  const blank = { paid: true, totalCents: amountCents, cashCents: 0, voucherCents: 0, consumptionCents: 0, balanceCents: 0, discountCents: 0 };

  if (source === 'platform-accounts') {
    let voucherCents = unitsToCents(row.electronicUnits ?? row.electronicCents);
    let consumptionCents = unitsToCents(row.voucherUnits ?? row.consumptionUnits ?? row.voucherCents ?? row.consumptionCents);
    let balanceCents = unitsToCents(row.walletUnits);
    if (!hasOwnUnits(row) && row.orderId) {
      const order = typeof store?.order === 'function' ? store.order(row.orderId) : null;
      if (order) {
        const split = paymentBreakdown(order);
        voucherCents = split.voucherCents;
        consumptionCents = split.consumptionCents;
        balanceCents = split.balanceCents;
      }
    }
    // 行金额可能与券合计有 1 分以内误差（四舍五入），差额留给现金，避免「三项不等于金额」。
    // 部分退款行会把整单的券额抄下来，此时券合计会大于行金额，必须按比例压回行金额，
    // 否则商家对账单上会出现「退了 5 元的单、券却退回 93 元」这种明显错乱。
    const unitsSum = voucherCents + consumptionCents + balanceCents;
    if (unitsSum > amountCents && unitsSum > 0) {
      const ratio = amountCents / unitsSum;
      voucherCents = Math.round(voucherCents * ratio);
      consumptionCents = Math.round(consumptionCents * ratio);
      balanceCents = Math.round(balanceCents * ratio);
    }
    const cashCents = Math.max(0, amountCents - voucherCents - consumptionCents - balanceCents);
    return {
      ...blank,
      cashCents: signed(cashCents),
      voucherCents: signed(voucherCents),
      consumptionCents: signed(consumptionCents),
      balanceCents: signed(balanceCents),
    };
  }

  // 渠道实收 / 线下转账：行金额只是**现金**部分，订单里用掉的券没有单独流水
  // （混合支付单线上只有一条「汇付实收 18.05」，券 0.95 是账户直接扣的）。
  // 所以券额从关联订单补齐，否则商家会以为这单没收过券、对不上会员的账面。
  if (source === 'wechat-pay' || source === 'offline-transfer') {
    const order = row.orderId && typeof store?.order === 'function' ? store.order(row.orderId) : null;
    // 退款行分两种，必须分开算，否则不是把现金多算就是把券算成凭空流出：
    //   · 整单退：券与现金一起退回（券回账户、现金原路退），按原单比例拆；
    //   · 部分退（行内带 partial）：只退现金，券不回来（上游 refundConsumptionPayment 只在整单退时执行）。
    if (row.type === 'refund') {
      const split = !row.partial && order ? paymentBreakdown(order) : null;
      const voucher = split?.voucherCents || 0;
      const consumption = split?.consumptionCents || 0;
      const cash = Math.max(0, amountCents - voucher - consumption);
      return { ...blank, cashCents: signed(cash), voucherCents: signed(voucher), consumptionCents: signed(consumption) };
    }
    const split = order ? paymentBreakdown(order) : null;
    return {
      ...blank,
      cashCents: signed(amountCents),
      voucherCents: signed(split?.voucherCents || 0),
      consumptionCents: signed(split?.consumptionCents || 0),
    };
  }

  // 本地记账 / 无来源的老流水：整笔都是现金。
  return { ...blank, cashCents: signed(amountCents) };
}

/** 把一组拆分累加成汇总（用于列表页表头/表尾）。 */
export function sumBreakdown(list) {
  const total = { paid: 0, unpaid: 0, orders: 0, totalCents: 0, cashCents: 0, voucherCents: 0, consumptionCents: 0, discountCents: 0 };
  for (const item of list || []) {
    if (!item) continue;
    total.orders += 1;
    // 未付款单只计数，不进金额：它没有支付构成，混进合计会把「已收多少」冲淡。
    if (!item.paid) { total.unpaid += 1; continue; }
    total.paid += 1;
    total.totalCents += item.totalCents || 0;
    total.cashCents += item.cashCents || 0;
    total.voucherCents += item.voucherCents || 0;
    total.consumptionCents += item.consumptionCents || 0;
    total.discountCents += item.discountCents || 0;
  }
  return total;
}

/** 订单行附加 `payment` 字段（不修改原对象，store 里的订单要保持干净）。 */
export const withPayment = row => (row && typeof row === 'object' ? { ...row, payment: paymentBreakdown(row) } : row);

/** 对账单行附加 `payment` 字段。 */
export const withLedgerPayment = (store, row) => (row && typeof row === 'object' ? { ...row, payment: ledgerBreakdown(store, row) } : row);
