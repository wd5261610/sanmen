/**
 * 配送订单的两张纸：发货单 + 结算单。
 *
 * ## 为什么分两张
 * 发货单贴在包裹上，快递和收货人都会看到，**绝不印金额**（印了等于把成交价公开）；
 * 结算单是商家与公司对账用的，全是金额，**不出门**。一张纸既要贴又要对账，
 * 就只能二选一地泄露信息，所以拆开。
 *
 * ## 与核销小票的关系
 * 排版工具（行宽、折行、两列、金额格式、撕纸线、飞鹅标签）全部复用 print-ticket.mjs，
 * 纸型也统一 58mm / 32 半角位，这样一台机器出的所有纸长得一样。
 *
 * ## 数据来源
 * 结算数字一律读 order.deliverySettlement 快照（发货那一刻算好的），
 * 本模块**不重算、不查价**。商品改价、门店改费率都不会让已发出的单子变数。
 */
import { splitByWidth, textWidth, columns, money, ticketDateTime, paperLineWidth, tearLine, labeledLine, ticketTags } from './print-ticket.mjs';

const clean = value => String(value ?? '').trim();

/** 行 → 飞鹅 content。与核销小票同一套标签，保证同一台机器输出风格一致。 */
function renderRows(rows, options = {}) {
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const body = rows.map(row => {
    if (row.tag === 'qr') return '<QR>' + row.value + '</QR><BR>';
    if (row.tag === 'blank') return '<BR>';
    const [open, close] = ticketTags[row.tag] || ['', ''];
    return open + row.text + close + '<BR>';
  });
  const seq = Number(options.printSeq) || 0;
  if (seq > 1) body.push('<C>第 ' + seq + ' 次打印 ' + (options.printedText || ticketDateTime(new Date().toISOString())) + '</C><BR>');
  const cutter = options.cutter === undefined ? width >= 48 : Boolean(options.cutter);
  if (cutter) body.push('<CUT>');
  else body.push('<C>' + tearLine(width) + '</C><BR>');
  return { content: body.join(''), lines: rows };
}

const orderNoLines = (order, push, width) => {
  push('订单号');
  // 订单号最长 36 位，58mm 只有 32 位：必须按纸型折行，不能指望机器自动折
  splitByWidth(clean(order.id), width).forEach(line => push(line, 'bold'));
};

/**
 * 发货单：贴在包裹上就能发走。
 * 只印「谁收、收什么、几件、走哪个快递、运单多少」，不印任何金额。
 */
export function shippingSheetLines(order, options = {}) {
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const rule = '-'.repeat(width);
  const rows = [];
  const push = (text, tag = '') => rows.push({ text, tag });
  const labeled = (label, value) => {
    if (!value) return;
    const [first, ...rest] = splitByWidth(value, Math.max(8, width - textWidth(label) - 1));
    push(label + ' ' + first);
    rest.forEach(line => push(line));
  };

  const address = order.address || {};
  const items = Array.isArray(order.items) ? order.items : [];
  const pieces = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);

  push('渔洲易选商城', 'big-center');
  push('发 货 单', 'big-center');
  push(rule);
  orderNoLines(order, push, width);
  push(columns('下单', ticketDateTime(order.paymentAt || order.createdAt), width));
  push(rule);
  labeled('收件人', address.name || '');
  // 电话必须完整：快递派件要打，打码就等于让派件员找不到人
  labeled('电话', address.phone || '');
  push('地址');
  splitByWidth(clean(address.address) || '（缺失，请联系客服补录）', width).forEach(line => push(line));
  push(rule);
  push('商品');
  for (const item of items) {
    const count = '×' + (Number(item.quantity) || 0);
    const [first, ...rest] = splitByWidth(clean(item.name) || '（未命名商品）', Math.max(8, width - textWidth(count) - 1));
    push(columns(first, count, width));
    rest.forEach(line => push('  ' + line));
  }
  push(rule);
  push(columns('合计', pieces + ' 件', width), 'bold');
  labeled('快递', clean(order.carrier) || '未填写');
  labeled('运单', clean(order.trackingNo) || '未填写');
  if (clean(order.note)) labeled('备注', clean(order.note));
  push(rule);
  push(labeledLine('发货人', width));
  push(columns('发货时间', ticketDateTime(order.shippedAt || new Date().toISOString()), width));
  return rows;
}

export function renderShippingSheet(order, options = {}) {
  return renderRows(shippingSheetLines(order, options), options);
}

const pricingText = settlement => {
  if (settlement.pricing === 'settlement-price') return '按商品结算价';
  if (settlement.pricing === 'mixed') return '结算价 + 费率';
  const bps = Number(settlement.feeBps) || 0;
  return bps ? '服务费率 ' + (bps / 100).toFixed(2) + '%' : '未设费率（按 0%）';
};

/**
 * 结算单：商家拿去和公司对账。
 * 金额全部读快照；现金 / 消费券 / 抵扣券分开列，绝不加成一个「营业额」。
 */
export function settlementSheetLines(order, options = {}) {
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const rule = '-'.repeat(width);
  const rows = [];
  const push = (text, tag = '') => rows.push({ text, tag });
  const settlement = order.deliverySettlement;
  if (!settlement) {
    push('渔洲易选商城', 'big-center');
    push('结 算 单', 'big-center');
    push(rule);
    orderNoLines(order, push, width);
    push(rule);
    push('本单缺少结算快照', 'center');
    push('请先在后台重新发货', 'center');
    return rows;
  }

  push('渔洲易选商城', 'big-center');
  push('结 算 单', 'big-center');
  push(rule);
  orderNoLines(order, push, width);
  push(columns('发货', ticketDateTime(settlement.at), width));
  push('商家');
  splitByWidth(clean(settlement.merchant?.name) || '平台直营', width).forEach(line => push(line, 'bold'));
  push(rule);
  push('商品明细');
  // 商品名独占整行（32 位能放 16 个汉字），数量与结算额另起一行右对齐。
  // 挤在一行只能给名字留 9 个汉字，「瘦身鱼排渔老板礼盒299型」会被切成两截，对账时要靠猜。
  for (const line of settlement.lines) {
    splitByWidth(clean(line.name) || '（未命名商品）', width).forEach(part => push(part));
    push(columns('  ×' + line.quantity, money(line.settlementCents), width));
  }
  push(rule);
  push(columns('订单总额', money(settlement.receivedCents), width), 'bold');
  push(columns('商品实收', money(settlement.goodsReceivedCents), width));
  push(columns('  现金', money(settlement.goodsCashCents ?? settlement.cashCents), width));
  if (settlement.consumptionCents) push(columns('  消费券', money(settlement.consumptionCents), width));
  if (settlement.electronicCents) push(columns('  抵扣券', money(settlement.electronicCents), width));
  push(columns('运费（归公司）', money(settlement.freightCents), width));
  push(rule);
  push(columns('商家应结', money(settlement.payableCents), width), 'bold');
  push(columns('平台服务费', money(settlement.feeCents), width));
  push(columns('计费方式', pricingText(settlement), width));
  if (settlement.warnings?.length) splitByWidth('注：' + settlement.warnings.join('；'), width).forEach(line => push(line));
  push(rule);
  push(labeledLine('商家签字', width));
  push(labeledLine('公司签字', width));
  return rows;
}

export function renderSettlementSheet(order, options = {}) {
  return renderRows(settlementSheetLines(order, options), options);
}
