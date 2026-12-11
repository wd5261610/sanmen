/**
 * 配送单的三张纸：备货单 / 取消单 / 退货单。
 *
 * ## 与「发货单/结算单」的区别
 * shippingSheet / settlementSheet 是**发货那一刻**给包裹和对账用的；
 * 这里的三张是**仓库动货之前与之后**的凭证：
 *   备货单 —— 付款满 N 分钟仍不取消才出，仓库照它拣货
 *   取消单 —— 备货单已经贴到拣货车上了，订单又整单退了，必须有张纸把它作废
 *   退货单 —— 货已经出门又退回来，退多少印多少，商家据此入库
 *
 * ## 为什么三张都要印「结算对象」
 * 这张纸是商家与平台结算的**唯一纸质依据**。同一笔订单可能由供应链直发、
 * 总仓出库、或某个入驻商家自己发，三种情况结算对象完全不同。纸上不写清
 * 谁发货、谁收钱，月底对账就只能靠回忆。
 *
 * ## 金额一律读订单快照
 * 成交额读 order.totalCents，券/现金拆分读 order.paymentPolicy 的单位数，
 * 商家应结读 merchantShareOf（与后台台账同一份口径）。本模块不查价、不重算商品。
 */
import { splitByWidth, textWidth, columns, money, ticketDateTime, paperLineWidth, tearLine, labeledLine, ticketTags } from './print-ticket.mjs';
import { merchantShareOf } from './merchant-onboarding.mjs';
import { platformMainShopId } from './business-model.mjs';
import { isSupplierOrder } from './supplier-order.mjs';

const clean = value => String(value ?? '').trim();

/** 订单的券 / 现金拆分。单位数 1 分 = 100，与 paymentPolicy.totalUnits 同一套刻度。 */
export function paymentBreakdown(order) {
  const policy = order?.paymentPolicy || {};
  const unitsToCents = units => Math.max(0, Math.round(Number(units || 0) / 100));
  const cashCents = Math.max(0, Number(policy.cashCents || 0));
  const consumptionCents = unitsToCents(policy.consumptionUnits);
  let electronicCents = unitsToCents(policy.electronicUnits);
  // 老订单可能只有 totalUnits：券按差额补，避免票面上「成交额 ≠ 券 + 现金」
  const totalCents = Number(order?.totalCents || 0);
  if (!electronicCents && totalCents > cashCents + consumptionCents) electronicCents = totalCents - cashCents - consumptionCents;
  return { totalCents, cashCents, electronicCents, consumptionCents, voucherCents: electronicCents + consumptionCents };
}

/**
 * 判定这单由谁发货。三种口径互斥，判定顺序不能换：
 *   ① 供应链代发 —— 任一商品命中供应链商品映射（与后台「供应链代发」灰标同一口径）
 *   ② 商家发货   —— 订单店铺不是平台主店
 *   ③ 总仓发货   —— 其余（平台主店 / 没挂店铺）
 * 先判②会把供应链代发单算成「商家发货」，票就打进某个商家店里去了。
 */
export function stockPartyOf(store, order) {
  const supplier = isSupplierOrder(store, order);
  const shopId = clean(order?.shopId) || platformMainShopId;
  if (supplier) {
    return { kind: 'supplier', label: '供应链代发 · 无需备货', hint: '仓库不要拣货，由供应链平台直发', name: '供应链平台' };
  }
  if (shopId !== platformMainShopId) {
    const shop = store.get('platformShops', shopId);
    const name = clean(shop?.shopname) || clean(shop?.name) || '未知商家';
    return { kind: 'merchant', label: '商家发货 · 结算至该商家', hint: '本单由「' + name + '」自行发货', name, shopId };
  }
  return { kind: 'warehouse', label: '总仓发货 · 仓库出库', hint: '总仓自营，按此单拣货打包', name: '渔洲易选 · 总仓' };
}

/**
 * 结算对象名。
 *
 * 易货单的 shopId 也是平台主店，真正收钱的是 items[0].barterMerchantId 指向的易货商户；
 * 票面若不写这个商家名，商家拿到纸也不知道这 90% 是不是自己的——那就等于白印。
 */
function settleTargetOf(store, order, party, share) {
  if (party.kind === 'merchant' && share.kind === 'merchant') return party.name;
  if (share.kind === 'barter') {
    const merchantId = clean(order.items?.[0]?.barterMerchantId || order.barterMerchantId);
    const merchantRow = merchantId ? store.get('barterMerchants', merchantId) : null;
    const name = clean(merchantRow?.name) || '易货商家';
    return merchantRow?.selfWarehouse ? name + '（平台自营仓 · 券账户）' : name + '（易货券账户）';
  }
  if (party.kind === 'supplier') return '平台 · 供应链代发';
  return '渔洲易选 · 平台自营';
}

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

/** 行工具：折行、两列、标签行，统一按 32 位排 */
function sheetBuilder(width) {
  const rows = [];
  const rule = '-'.repeat(width);
  const push = (text, tag = '') => rows.push({ text, tag });
  const wrap = (text, tag = '') => splitByWidth(clean(text), width).forEach(line => push(line, tag));
  const labeled = (label, value, tag = '') => {
    const text = clean(value);
    if (!text) return;
    const [first, ...rest] = splitByWidth(text, Math.max(8, width - textWidth(label) - 1));
    push(label + ' ' + first, tag);
    rest.forEach(line => push('  ' + line));
  };
  return { rows, rule, push, wrap, labeled };
}

/** 商品区：名字独占整行，数量与金额另起一行右对齐（与结算单一致） */
function itemsBlock(b, items, { strike = false } = {}) {
  const tag = strike ? 'bold' : '';
  for (const item of items || []) {
    const name = clean(item.name) || '（未命名商品）';
    splitByWidth(name, b.width || 32).forEach(line => b.push(line, tag));
    const count = '×' + (Number(item.quantity) || 0);
    const amount = Number(item.subtotalCents ?? (Number(item.unitCents || 0) * (Number(item.quantity) || 0)));
    b.push(columns(('  ' + count) + (strike ? '（作废）' : ''), Number.isSafeInteger(amount) ? money(amount) : '—'));
  }
}

function signLines(b, labels) {
  b.push(b.rule);
  b.push(labels.join('    '));
  // 58mm 一行放不下两个长标签时改成两行，各留手写空间
  if (textWidth(labels.join('    ')) > (b.width || 32)) {
    b.rows.splice(b.rows.length - 1, 1);
    labels.forEach(label => b.push(labeledLine(label, b.width || 32)));
  }
  return b;
}

function issueFooter(b, title, issueNo, order, options) {
  b.push(b.rule);
  if (issueNo) b.push(columns(title + '号', issueNo));
  b.push(columns('打印', ticketDateTime(options.printedAt || new Date().toISOString()) + ' 第 ' + (Number(options.printSeq) || 1) + ' 次'));
}

/**
 * 备货单。
 * options: { paper, lineWidth, cutter, printSeq, delayMinutes, issueNo, deviceName }
 */
export function stockSheetLines(store, order, options = {}) {
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const b = sheetBuilder(width);
  b.width = width;
  const party = stockPartyOf(store, order);
  const share = merchantShareOf(store, order);
  const pay = paymentBreakdown(order);
  const address = order.address || {};
  const items = Array.isArray(order.items) ? order.items : [];
  const pieces = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const delay = Number.isFinite(Number(options.delayMinutes)) ? Number(options.delayMinutes) : 10;

  b.push('渔洲易选商城', 'big-center');
  b.push('配 送 备 货 单', 'big-center');
  // 横幅用方括号 + 大字：飞鹅不支持反白，只能靠符号把这一行顶出来
  b.push('【' + party.label + '】', 'center');
  b.push(party.hint, 'center');
  b.push(b.rule);
  b.push('订单号');
  splitByWidth(clean(order.id), width).forEach(line => b.push(line, 'bold'));
  b.push(columns('支付', ticketDateTime(order.paymentAt || order.createdAt)));
  b.push(columns('出单', ticketDateTime(options.printedAt || new Date().toISOString()) + '（+ ' + delay + ' 分）'));
  b.push(b.rule);

  b.push('发货方');
  splitByWidth(party.name, width).forEach(line => b.push(line, 'bold'));
  if (party.kind === 'merchant') {
    const shop = store.get('platformShops', party.shopId);
    if (clean(shop?.address)) b.labeled('店铺地址', shop.address);
  }
  if (party.kind === 'supplier') {
    const sn = clean(order.supplierOrder?.outOrderSn || order.supplierOrder?.supplierOrderNo || '');
    if (sn) b.labeled('对方单号', sn);
  }
  if (party.kind === 'warehouse') {
    const cfg = store.setting('config') || {};
    b.labeled('出货仓', clean(cfg.sendAddress) || '三门农博园总仓');
  }
  b.push(b.rule);

  b.push('收件信息');
  b.labeled('收件人', address.name || '（缺）', 'bold');
  // 电话必须完整：派件员要打，打码等于让人找不到收货人
  b.labeled('电话', address.phone || '（缺）');
  b.push('地址');
  splitByWidth(clean(address.address) || '（缺失，请联系客服补录）', width).forEach(line => b.push(line));
  if (clean(order.note)) b.labeled('备注', order.note);
  b.push(b.rule);

  b.push('商品');
  itemsBlock(b, items);
  b.push(b.rule);
  b.push(columns('合计', pieces + ' 件'), 'bold');
  b.push(b.rule);

  b.push(columns('成交额', money(pay.totalCents)), 'bold');
  if (pay.electronicCents) b.push(columns('  抵扣券', money(pay.electronicCents)));
  if (pay.consumptionCents) b.push(columns('  消费券', money(pay.consumptionCents)));
  if (pay.cashCents) b.push(columns('  现金', money(pay.cashCents)));
  if (Number(order.freightCents)) b.push(columns('  其中运费', money(Number(order.freightCents))));
  b.push(b.rule);

  b.push('结算对象');
  splitByWidth(settleTargetOf(store, order, party, share), width).forEach(line => b.push(line, 'bold'));
  if (share.kind === 'barter') {
    // 易货纯券单：钱不走现金，票面必须写清是券口径，否则商家以为我们会打现金
    b.push(columns('应结（券）', money(share.merchantCents)), 'bold');
    if (share.referrerCents) b.push(columns('  买家邀请人', money(share.referrerCents)));
    b.push(columns('  平台留存', money(share.platformCents)));
    b.push('券分账 ' + (share.bps / 100) + '/' + (Number(share.referrerBps || 0) / 100) + '/' + ((10000 - share.bps - Number(share.referrerBps || 0)) / 100) + '（运费不进分账）');
  } else if (share.kind === 'merchant') {
    b.push(columns('应结', money(share.merchantCents)), 'bold');
    b.push(columns('  平台留存', money(share.platformCents)));
    b.push(share.ruleText);
  } else if (share.kind === 'platform') {
    b.push(columns('平台自营', money(share.totalCents)), 'bold');
    b.push('全额归平台，不产生商家台账');
  } else {
    // 算不出分账时不能瞎印数字：写清原因，让仓库/商家去找人核
    b.push(columns('应结', '待核'), 'bold');
    b.push(share.ruleText || '无法判定分账对象');
  }
  if (party.kind === 'supplier') b.push('供应链代发：货款先归平台，再与供应商结算');

  issueFooter(b, '备货单', clean(options.issueNo), order, options);
  signLines(b, party.kind === 'supplier' ? ['备货', '发货'] : party.kind === 'merchant' ? ['商家签字', '快递'] : ['拣货人', '打包人']);
  return b.rows;
}

export function renderStockSheet(store, order, options = {}) {
  return renderRows(stockSheetLines(store, order, options), options);
}

/**
 * 取消单：备货单已经出过纸，订单整单退了，必须有张纸把原单作废。
 *
 * 三种情形在一张纸上表达：
 *   原单已出纸 → 印原单号，仓库见到立刻停拣
 *   原单没出纸 → 印「未出纸」，仓库无需动作（避免仓库去找一张不存在的纸）
 *   部分取消   → 只划掉退掉的行，剩余仍在备货
 */
export function cancelSheetLines(store, order, refund, options = {}) {
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const b = sheetBuilder(width);
  b.width = width;
  const party = stockPartyOf(store, order);
  const share = merchantShareOf(store, order);
  const pay = paymentBreakdown(order);
  const refundItems = Array.isArray(refund?.items) ? refund.items : [];
  const partial = refund?.scope === 'partial';
  const refundCents = Math.max(0, Number(refund?.refundCents || 0));
  // 部分取消的回冲金额按「退款额占成交额」同比例冲商家应结，避免整单冲回把没退的货也冲掉
  const ratio = pay.totalCents > 0 ? Math.min(1, refundCents / pay.totalCents) : 1;
  const reversedMerchant = partial ? Math.round(share.merchantCents * ratio) : share.merchantCents;

  b.push('渔洲易选商城', 'big-center');
  b.push(partial ? '部 分 取 消 单' : '取 消 单', 'big-center');
  b.push(options.originalIssued ? '【作 废 · 原备货单停用】' : '【作 废 · 原备货单未出纸】', 'center');
  b.push(options.originalIssued ? '仓库见到此单请立即停止拣货' : '此单仅作注销留档，仓库无需操作', 'center');
  b.push(b.rule);
  b.push('订单号');
  splitByWidth(clean(order.id), width).forEach(line => b.push(line, 'bold'));
  b.push(columns('支付', ticketDateTime(order.paymentAt || order.createdAt)));
  b.push(columns('取消', ticketDateTime(options.printedAt || new Date().toISOString())));
  b.push(b.rule);

  b.labeled('原备货单', clean(options.originalIssueNo) || (options.originalIssued ? '（未记录）' : '未打印'));
  b.labeled('原发货方', party.name);
  if (clean(refund?.reason)) b.labeled('原因', refund.reason);
  b.push(b.rule);

  b.push(partial ? '本次取消商品' : '原商品');
  itemsBlock(b, partial && refundItems.length ? refundItems : (order.items || []), { strike: true });
  b.push(b.rule);

  b.push(columns('结算金额', money(0)), 'bold');
  b.push(columns('原 ' + money(pay.totalCents) + ' 已冲销', '—'));
  b.push(b.rule);
  b.push('分账冲回（' + (partial ? '按退款额比例' : '全额') + '）');
  b.push(columns('  ' + (share.kind === 'merchant' ? clean(party.name).slice(0, 12) : '商家'), '-' + money(reversedMerchant)));
  if (share.kind === 'barter') {
    b.push(columns('  买家邀请人', '-' + money(Math.round(Number(share.referrerCents || 0) * (partial ? ratio : 1)))));
    b.push(columns('  平台留存', '-' + money(Math.max(0, (partial ? refundCents : pay.totalCents) - reversedMerchant - Math.round(Number(share.referrerCents || 0) * (partial ? ratio : 1))))));
  } else {
    b.push(columns('  平台留存', '-' + money(Math.max(0, (partial ? refundCents : pay.totalCents) - reversedMerchant))));
  }

  issueFooter(b, '取消单', clean(options.issueNo), order, options);
  signLines(b, ['仓库确认', '经办人']);
  return b.rows;
}

export function renderCancelSheet(store, order, refund, options = {}) {
  return renderRows(cancelSheetLines(store, order, refund, options), options);
}

/**
 * 退货单：货已经发出去了又退回来，商家据此入库。
 *
 * 按**审批金额**印，不按订单金额印：部分退货时若印整单额，商家会把整单当退货入库。
 * 剩余可退单独一行，是商家最容易和客服扯皮的地方。
 */
export function returnSheetLines(store, order, refund, options = {}) {
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const b = sheetBuilder(width);
  b.width = width;
  const party = stockPartyOf(store, order);
  const share = merchantShareOf(store, order);
  const pay = paymentBreakdown(order);
  const refundItems = Array.isArray(refund?.items) ? refund.items : [];
  const partial = refund?.scope === 'partial';
  const refundCents = Math.max(0, Number(refund?.refundCents || 0) || (partial ? 0 : pay.totalCents));
  const ratio = pay.totalCents > 0 ? Math.min(1, refundCents / pay.totalCents) : 1;
  const returnedPieces = refundItems.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const totalPieces = (order.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);

  b.push('渔洲易选商城', 'big-center');
  b.push('退 货 单', 'big-center');
  b.push(partial ? '【部分退货 · 已退 ' + returnedPieces + '/' + totalPieces + ' 件】' : '【退货入库 · 已退款】', 'center');
  b.push('货已回到' + (party.kind === 'merchant' ? '商家' : '仓库') + '，请核对后入库', 'center');
  b.push(b.rule);
  b.push('订单号');
  splitByWidth(clean(order.id), width).forEach(line => b.push(line, 'bold'));
  b.push(columns('支付', ticketDateTime(order.paymentAt || order.createdAt)));
  b.push(columns('发货', ticketDateTime(order.shippedAt || '')));
  b.push(columns('退货', ticketDateTime(refund?.approvedAt || refund?.refundRequestedAt || options.printedAt || new Date().toISOString())));
  b.push(b.rule);

  b.labeled('发货方', party.name);
  if (clean(order.trackingNo)) b.labeled('原运单', order.trackingNo);
  if (clean(refund?.reason)) b.labeled('原因', refund.reason);
  b.push(b.rule);

  b.push(partial ? '本次退回' : '退回商品');
  itemsBlock(b, refundItems.length ? refundItems : (order.items || []));
  if (partial) {
    const rest = (order.items || []).map(item => {
      const back = refundItems.filter(row => row.productId === item.productId && (row.skuId || '') === (item.skuId || ''))
        .reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
      const left = (Number(item.quantity) || 0) - back;
      return { name: item.name, quantity: left, subtotalCents: Number(item.unitCents || 0) * left };
    }).filter(item => item.quantity > 0);
    if (rest.length) {
      b.push(b.rule);
      b.push('仍在客户手中');
      itemsBlock(b, rest);
    }
  }
  b.push(b.rule);

  b.push(columns('退货金额', money(refundCents)), 'bold');
  b.push('退款原路退回买家');
  b.push(b.rule);
  b.push('分账冲回（' + (partial ? '按退货额比例' : '全额') + '）');
  b.push(columns('  ' + (share.kind === 'merchant' ? clean(party.name).slice(0, 12) : '商家'), '-' + money(Math.round(share.merchantCents * (partial ? ratio : 1)))));
  b.push(columns('  平台留存', '-' + money(Math.max(0, refundCents - Math.round(share.merchantCents * (partial ? ratio : 1))))));

  issueFooter(b, '退货单', clean(options.issueNo), order, options);
  signLines(b, ['仓库入库', '经办人']);
  return b.rows;
}

export function renderReturnSheet(store, order, refund, options = {}) {
  return renderRows(returnSheetLines(store, order, refund, options), options);
}
