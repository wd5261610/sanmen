// Presentation uses the server's quoted/frozen components, never a second ratio calculation.
// 券与积分是购物抵扣权益，不是人民币：展示一律不带货币符号，只带单位。
const voucherUnitNote = '券与积分是购物抵扣权益，不是人民币，不能充值、转账或提现。';
function paymentSummary(source) {
  const payment = source.payment || {}, policy = payment.policy || {};
  // 新普通商城单只展示实付金额：原价、抵扣券、随机立减由后台内部记账，不再进入订单/支付页。
  const orderAmountCents = Number(source.orderAmountCents);
  const simple = source.orderAmountOnly === true && Number.isInteger(orderAmountCents);
  // 特惠套餐（2026-12-08 起）用消费券支付：抵扣栏要显示消费券而不是抵扣券，
  // 否则会员会看到「本次抵扣 0.00 券」却实际被扣了消费券。
  const isPackage = payment.specialPackage === true || source.specialPackage === true;
  const packageVoucher = payment.consumptionApplied || '0.00';
  const cashPayment = payment.cashPayment === true;
  const hasCash = cashPayment && policy.cashCents > 0;
  const hasWallet = !cashPayment && policy.walletUnits > 0;
  // 配送价 = 自提价 + 运费（2026-12-04 定）：配送单把「商品总价」和「运费」合成一个到手价，
  // 结算页不再出现单独的运费行；自提单本来就不产生运费，标成「自提价」即可。
  const fulfillment = source.fulfillment || '';
  const freightNumber = Number(source.freight || 0);
  const mergeFreight = fulfillment === 'delivery' && freightNumber > 0;
  const grossCents = Math.round(Number(source.subtotal || 0) * 100) + (mergeFreight ? Math.round(freightNumber * 100) : 0);
  // 套餐没有现金时，应付栏要显示消费券数量而不是 0.00 元，避免会员误以为不用付钱。
  const packageOnlyVoucher = isPackage && !hasCash && !hasWallet;
  return {
    isCashier: Boolean(source.orderId),
    simple,
    dueLabel: simple ? '订单金额' : source.localRecording ? '本地记账金额' : source.paid ? '支付金额' : ['cancelled', 'refunded'].includes(source.state) ? '原需付款' : '需付款',
    quantity: source.quantity || (source.items || []).reduce((sum, item) => sum + item.quantity, 0),
    subtotal: simple ? (orderAmountCents / 100).toFixed(2) : (grossCents / 100).toFixed(2),
    freight: mergeFreight ? '0.00' : (source.freight || '0.00'),
    grossLabel: simple ? '订单金额' : mergeFreight ? '配送价（含运费）' : fulfillment === 'pickup' ? '自提价' : '商品总价',
    fulfillment,
    deduction: simple ? '0.00' : isPackage ? packageVoucher : payment.electronicRequired,
    deductionLabel: isPackage
      ? (source.paid ? '已用消费券' : source.state === 'refunded' ? '原用消费券' : '本次消费券')
      : source.paid ? '已抵扣' : source.state === 'refunded' ? '原抵扣' : '本次抵扣',
    deductionNote: isPackage
      ? (source.paid ? '消费券已按本订单的实际付款组合扣除。' : source.state === 'refunded' ? '订单已退款，消费券退回情况可在原账户流水查看。' : '消费券全额优先抵扣：账户有多少先抵多少，不足部分已计入现金；付款成功后扣除对应消费券。')
      : source.paid ? '抵扣券已按本订单的付款组合抵扣。' : source.state === 'refunded' ? '订单已退款，抵扣券退回情况可在原账户流水查看。' : source.state === 'cancelled' ? '订单已取消，本次付款组合不再扣除抵扣券。' : '抵扣券抵扣已计入本次付款组合，付款成功后扣除对应抵扣券。',
    payable: simple ? (orderAmountCents / 100).toFixed(2) : cashPayment ? payment.cashRequired : payment.walletRequired || '0.00',
    randomDiscount: (Number(source.randomDiscountCents || 0) / 100).toFixed(2),
    hasRandomDiscount: !simple && Number(source.randomDiscountCents || 0) > 0,
    // 纯券单（易货专区、以及券比例 100% 的订单）没有现金可付，合计栏不能再显示 ¥0.00，
    // 改为显示应付券数与「券」单位，避免会员误以为这笔不用付钱。
    payableDisplay: simple ? (orderAmountCents / 100).toFixed(2) : packageOnlyVoucher
      ? packageVoucher
      : !hasCash && !hasWallet ? (payment.electronicRequired || '0.00') : cashPayment ? payment.cashRequired : payment.walletRequired || '0.00',
    payableSymbol: simple ? '¥' : packageOnlyVoucher || (!hasCash && !hasWallet) ? '券 ' : '¥',
    electronicAvailable: payment.electronicAvailable,
    consumptionAvailable: payment.consumptionAvailable,
    isPackage,
    electronicPercent: policy.electronicPercent,
    consumptionPercent: policy.consumptionPercent,
    remainderPercent: cashPayment ? policy.cashPercent : policy.walletPercent,
    cashPayment,
    method: hasCash ? '在线支付' : hasWallet ? '余额支付' : isPackage ? '消费券支付' : '抵扣券支付',
    methodSymbol: hasCash ? '微' : hasWallet ? '余' : '券',
    hasCash,
    sufficient: payment.sufficient,
    unit: '券',
    unitNote: voucherUnitNote
  };
}
function offlinePaymentSummary(quote) {
  const hasCash = quote.cashCents > 0;
  const electronic = quote.electronicUnits > 0, consumption = quote.consumptionUnits > 0;
  return {
    offline: true, legacyElectronic: electronic, quantity: quote.quantity, subtotal: quote.total,
    unitPrice: (quote.unitCents / 100).toFixed(2), freight: '0.00',
    deduction: ((quote.electronicUnits + quote.consumptionUnits) / 10000).toFixed(2),
    payable: quote.cash, dueLabel: quote.cashCents > 0 ? '需付现金' : '无需再付现金', deductionLabel: '本次合计抵扣',
    electronicRequired: quote.electronic, consumptionRequired: quote.consumption,
    electronicAvailable: quote.electronicAvailable, consumptionAvailable: quote.consumptionAvailable,
    deductionNote: electronic ? '历史付款组成仅供回溯，退款按原凭证处理。' : '抵扣金额按本次后台报价显示。付款成功后扣除对应消费券；券不足的部分已计入现金，未付款不扣券。',
    method: hasCash ? '在线支付' : electronic && consumption ? '券账户支付' : consumption ? '消费券支付' : '抵扣券支付',
    methodSymbol: hasCash ? '微' : '券', hasCash,
    unit: '券', unitNote: voucherUnitNote,
    channelNote: (electronic ? '历史抵扣券 ' + quote.electronic + ' · ' : '') + '消费券 ' + quote.consumption
  };
}
module.exports = { paymentSummary, offlinePaymentSummary };
