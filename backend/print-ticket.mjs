// 核销小票票面渲染：把已核销订单归一化为票面模型，再渲染成飞鹅云打印的 content 字符串。
// 纯函数，不碰数据库、不发网络请求，便于单元测试与后台预览。
//
// 统一走 58mm 热敏（飞鹅 FP-V58-H 这类小票机）：
//   58mm → 打印宽 48mm，Font A 一行 32 个半角位（16 汉字），整卷 57.5mm
// 票面按 32 位重排过：标题压三行、说明并一行、签字声明拆两行、长单号与地址主动折行。
// 折行、分隔线、签字横线、右对齐填充全部按行宽算，超宽会触发机器自动折行、把金额挤到下一行。
//
// 80mm（48 位）只作历史数据兼容保留：老设备记录里可能有 paperWidth=80mm，
// 渲染仍算得出行宽，但不再作为可选纸型出现在后台。

export const ticketPapers = { '58mm': 32, '80mm': 48 };
export const ticketPaper = '58mm';
export const ticketLineWidth = ticketPapers[ticketPaper];
export const customerServicePhone = '400-888-8888';

// 纸型 → 行宽；未知纸型按 58mm 处理，避免脏数据把票面打成一行字。
export function paperLineWidth(paper) {
  return ticketPapers[paper] || ticketLineWidth;
}
// 行宽按「热敏机实际占用几个半角位」算，不是按 Unicode 码位算。
//
// 坑：飞鹅走 GBK 编码，下面这些 Latin-1 字符在 GBK 里是**全角双字节**，
// 机器按 2 个半角位排，但 Unicode 上看着像半角：
//   ¥ U+00A5 → 0xA1EA      · U+00B7 → 0xA1A4      × U+00D7 → 0xA1C1
//   ° U+00B0 → 0xA1E3      ± U+00B1 → 0xA1C0      ÷ U+00F7 → 0xA1C2
//   § U+00A7 → 0xA1A7      ¤ U+00A4 → 0xA1A5      ¨ U+00A8 → 0xA1A8
// 曾经按 1 位算，80mm（48 位）有 16 位余量看不出来；58mm（32 位）刚好顶满，
// 结果「合计 ¥0.00」末尾那个 0 被挤到下一行、撕纸线的点也掉行。
const gbkWide = /[\u00a4\u00a5\u00a7\u00a8\u00b0\u00b1\u00b7\u00d7\u00f7]/;
const isWide = char => char.charCodeAt(0) > 0xff || gbkWide.test(char);

export function textWidth(value) {
  let width = 0;
  for (const char of String(value ?? '')) width += isWide(char) ? 2 : 1;
  return width;
}

// 折行断点：避免把「春节限定」切成「春节限」/「定」这类断词事故。
//   断在分隔符之后：· ， 、 。 ； ： / - 空格
//   断在开括号之前：（ ( 【 —— 括号与其内容不该被拆开
const breakAfter = new Set(['·', '，', '、', '。', '；', '：', '/', '-', ' ']);
const breakBefore = new Set(['（', '(', '【']);

// 往回找最近的分隔符，只有回退幅度不大（不低于行宽的 60%）才采用：
// 否则为了断词把首行砍掉一半，既难看又多费纸。
function softBreak(line, width) {
  for (let i = line.length - 1; i > 0; i -= 1) {
    const prev = line[i - 1];
    const opening = breakBefore.has(prev);
    if (!opening && !breakAfter.has(prev)) continue;
    const head = line.slice(0, opening ? i - 1 : i);
    if (!head) continue;
    if (textWidth(head) < width * 0.6) return line;
    return head;
  }
  return line;
}

// 按显示宽度折行，超长商品名不会把右侧数量挤出票面。
export function splitByWidth(value, width = ticketLineWidth) {
  const lines = [];
  let rest = String(value ?? '');
  while (rest) {
    let line = '', used = 0;
    for (const char of rest) {
      const size = isWide(char) ? 2 : 1;
      if (used + size > width) break;
      line += char; used += size;
    }
    // 一个字符都放不下（行宽比单字还窄）：硬塞一个，避免死循环
    if (!line) line = rest[0];
    // 还有后续才回溯断点；最后一行不必回退
    if (line.length < rest.length) line = softBreak(line, width);
    lines.push(line);
    rest = rest.slice(line.length).replace(/^\s+/, '');
  }
  return lines.length ? lines : [''];
}

// 左文 + 填充空格 + 右文，总是正好 width 位；放不下时截断左文，右侧金额绝不被压掉。
export function columns(left, right = '', width = ticketLineWidth) {
  const text = String(left ?? ''), tail = String(right ?? '');
  const tailWidth = textWidth(tail), room = width - tailWidth;
  if (room <= 0) return tail;
  let head = '';
  for (const char of text) {
    const size = isWide(char) ? 2 : 1;
    if (textWidth(head) + size > room - (tail ? 1 : 0)) break;
    head += char;
  }
  const filler = Math.max(tail ? 1 : 0, room - textWidth(head));
  return head + ' '.repeat(filler) + tail;
}

export function money(cents) {
  if (!Number.isSafeInteger(cents)) throw Object.assign(new Error('票面金额必须为整数分'), { status: 400 });
  const negative = cents < 0, value = (Math.abs(cents) / 100).toFixed(2), [whole, frac] = value.split('.');
  return (negative ? '-' : '') + '¥' + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + frac;
}

const beijing = iso => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
// 票面只到分钟：秒对提货核对没有意义，还会把一行撑宽。
export const ticketDateTime = iso => iso ? beijing(iso).slice(0, 16) : '';
export const ticketDate = iso => iso ? beijing(iso).slice(0, 10) : '';

const clean = value => String(value ?? '').trim();
const maskPhone = phone => {
  const digits = clean(phone).replace(/\D/g, '');
  return digits.length === 11 ? digits.slice(0, 3) + '****' + digits.slice(7) : '';
};

/**
 * 票面模型（与订单表解耦）
 * { orderNo, store:{name,address,phone}, memberName, memberPhone,
 *   items:[{name,quantity,unitCents,lineCents}], totalCents,
 *   payments:[{label,cents}], giftCents, createdText, redeemedText, redeemedBy, pickupDateText }
 */
export function ticketModel(input) {
  const items = (Array.isArray(input?.items) ? input.items : []).map(item => ({
    name: clean(item.name) || '商品',
    quantity: Number(item.quantity) || 0,
    unitCents: Number.isSafeInteger(item.unitCents) ? item.unitCents : null,
    lineCents: Number.isSafeInteger(item.lineCents) ? item.lineCents : null,
  }));
  if (!items.length) throw Object.assign(new Error('票面至少需要一件商品'), { status: 400 });
  const payments = (Array.isArray(input.payments) ? input.payments : [])
    .filter(row => Number.isSafeInteger(row.cents) && row.cents !== 0)
    .map(row => ({ label: clean(row.label), cents: row.cents }));
  return {
    orderNo: clean(input.orderNo),
    store: { name: clean(input.store?.name), address: clean(input.store?.address), phone: clean(input.store?.phone) },
    memberName: clean(input.memberName),
    memberPhone: clean(input.memberPhone),
    items,
    totalCents: Number.isSafeInteger(input.totalCents) ? input.totalCents : items.reduce((n, i) => n + (i.lineCents || 0), 0),
    payments,
    giftCents: Number.isSafeInteger(input.giftCents) ? input.giftCents : 0,
    createdText: clean(input.createdText),
    redeemedText: clean(input.redeemedText),
    redeemedBy: clean(input.redeemedBy),
    // 取货日期不再留手写空位：核销即提货，直接打核销当天。
    // 三种来源依次兜底：显式日期 → 核销时间戳 → 已格式化的核销文本前 10 位。
    pickupDateText: clean(input.pickupDateText) || ticketDate(input.redeemedAt || '') || clean(input.redeemedText).slice(0, 10),
  };
}

// 门店订单（offlineOrders）：整单一次核销，单价、份数都在快照里。
export function offlineTicketModel(store, order) {
  const shop = store.get('stores', order.storeId) || {};
  const payments = [{ label: '现金', cents: order.cashCents || 0 }];
  const consumptionCents = (order.consumptionUnits || 0) / 100;
  const electronicCents = (order.electronicUnits || 0) / 100;
  if (electronicCents) payments.push({ label: '抵扣券抵扣', cents: electronicCents });
  if (consumptionCents) payments.push({ label: '消费券抵扣', cents: consumptionCents });
  return ticketModel({
    orderNo: order.id,
    store: shop,
    memberName: order.memberName || '',
    memberPhone: order.memberPhone || '',
    items: [{ name: order.productName, quantity: order.quantity, unitCents: order.unitCents, lineCents: order.totalCents }],
    totalCents: order.totalCents,
    payments,
    giftCents: (order.rewardTotalUnits || 0) / 100,
    createdText: ticketDateTime(order.createdAt),
    redeemedText: ticketDateTime(order.redeemedAt),
    redeemedBy: order.redeemedBy || '',
    redeemedAt: order.redeemedAt,
  });
}

// 自提订单（自营专区 / 特惠套餐）：付款凭证里 cashCents 含券，真实现金要减去券的部分。
export function pickupTicketModel(store, order) {
  const receipt = order.pickupReceipt || {};
  const point = receipt.point || order.pickup || {};
  const paid = receipt, payment = order.consumptionPayment;
  let payments = [];
  if (payment && !payment.returnedAt) {
    const voucherCents = (payment.voucherUnits || 0) / 100;
    const electronicCents = (payment.electronicUnits || 0) / 100;
    const cashCents = order.wechatPaySnapshot ? Number(order.wechatPayment?.amountCents || 0) : Math.max(0, (payment.cashCents || 0) - voucherCents);
    payments = [{ label: '现金', cents: cashCents }, { label: '抵扣券抵扣', cents: electronicCents }, { label: '消费券抵扣', cents: voucherCents }];
  } else if (order.promotionPayment && order.promotionWon) {
    // 拼团中奖单没有 consumptionPayment：钱是按 40% 抵扣券 + 60% 消费券双账户扣的，
    // 票面必须原样拆开，否则「合计 99.00 却没有付款方式」会被当成漏收款。
    const pay = order.promotionPayment;
    payments = [
      { label: '抵扣券抵扣', cents: Math.round(Number(pay.electronicUnits || 0) / 100) },
      { label: '消费券抵扣', cents: Math.round(Number(pay.consumptionUnits || 0) / 100) },
    ].filter(row => row.cents > 0);
  } else if (order.wechatPayment?.source === 'wechat-pay') {
    payments = [{ label: '现金', cents: Number(order.wechatPayment.amountCents || order.totalCents) }];
  }
  return ticketModel({
    orderNo: order.id,
    store: { name: point.name, address: point.address, phone: point.phone },
    memberName: order.memberName || '',
    memberPhone: order.memberPhone || '',
    items: (order.items || []).map(item => ({ name: item.name, quantity: item.quantity, unitCents: Number.isSafeInteger(item.unitCents) ? item.unitCents : null, lineCents: null })),
    totalCents: order.totalCents,
    payments,
    createdText: ticketDateTime(order.createdAt),
    redeemedText: ticketDateTime(paid.at),
    redeemedBy: paid.method || '',
    redeemedAt: paid.at,
  });
}

const copyTitles = { customer: '—— 客 户 联 ——', stub: '—— 存 根 联 ——' };

// 撕纸提示：· 在 GBK 是全角（2 位），按行宽决定两侧各放几个点，绝不折行。
export const tearLine = width => {
  const text = '沿此线撕开';           // 10 个半角位
  // n 个「· 」= 3n-1 位（· 是 2 位、间隔 1 位），两侧各加一个空格后总宽 6n+10
  const dots = Math.max(1, Math.floor((width - textWidth(text) - 2) / 6));
  const side = Array(dots).fill('·').join(' ');
  return side + ' ' + text + ' ' + side;
};

// 「客户签字 ______」：标签 + 空格 + 下划线填满行宽，横线末端正好到纸边。
export const labeledLine = (label, width) => label + ' ' + '_'.repeat(Math.max(0, width - textWidth(label) - 1));

// 返回结构化行，供预览、测试与实际下发共用一套排版。
// options.lineWidth：行宽（半角位），默认 32（58mm）；options.paper：'58mm' | '80mm'，优先取 lineWidth。
export function ticketLines(model, copy = 'customer', options = {}) {
  if (!copyTitles[copy]) throw Object.assign(new Error('联次不正确'), { status: 400 });
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0
    ? options.lineWidth
    : paperLineWidth(options.paper);
  const rule = '-'.repeat(width);
  const stub = copy === 'stub';
  const out = [];
  const push = (text, tag = '') => out.push({ text, tag });
  const divider = () => push(rule);
  // 标签 + 值：值超宽就折行、续行左对齐。58mm 只有 32 位，核销人这类自由文本
  // 用右对齐会在放不下时把标签吃掉（「核销人」变成「核销」），所以单独一套。
  const labeled = (label, value) => {
    if (!value) return;
    const [first, ...rest] = splitByWidth(value, width - textWidth(label) - 1);
    push(label + ' ' + first);
    rest.forEach(line => push(line));
  };

  push('渔洲易选商城', 'big-center');
  push('提货核销凭证', 'big-center');
  push(copyTitles[copy], 'center');
  divider();
  push('订单号');
  // 订单号长时可到 36 位（OFF- + 32 位十六进制），58mm 一行只有 32 位：必须按纸型折行，
  // 不能指望机器自动折——热敏机自动折行会把后面的分隔线一起带歪。
  splitByWidth(model.orderNo, width).forEach(line => push(line, 'bold'));
  if (stub) {
    const masked = maskPhone(model.memberPhone);
    if (model.memberName || masked) push(columns('会员', [model.memberName, masked].filter(Boolean).join(' '), width));
  }
  out.push({ text: '', tag: 'qr', value: model.orderNo });
  // 两行说明并成一行：58mm 每省一行都是省纸，且这两句本来就是同一件事。
  push('扫码复核 · 售后出示', 'center');
  divider();
  for (const item of model.items) {
    const count = '×' + item.quantity;
    const [first, ...rest] = splitByWidth(item.name, width - textWidth(count) - 1);
    push(columns(first, count, width));
    rest.forEach(line => push(line));
    if (item.unitCents !== null) push(columns('单价 ' + money(item.unitCents).slice(1), item.lineCents !== null ? money(item.lineCents) : '', width));
  }
  divider();
  push(columns('合计', money(model.totalCents), width), 'bold');
  for (const row of model.payments) push(columns(row.label, money(row.cents), width));
  divider();
  if (model.store.name) {
    push('提货门店');
    // 门店名是自由文本，不能按固定长度假设：真实店名会带商场与楼层
    // （「渔洲易选·宝安中心旗舰店（壹方城 B2 层）」= 38 位），58mm 一行只有 32 位，
    // 不主动折行就会让机器自动折、把后面的地址挤乱。首行加粗，续行普通。
    const [nameFirst, ...nameRest] = splitByWidth(model.store.name, width);
    push(nameFirst, 'bold');
    nameRest.forEach(line => push(line));
    if (model.store.address) splitByWidth(model.store.address, width).forEach(line => push(line));
    if (model.store.phone) push(model.store.phone);
    divider();
  }
  if (model.createdText) push(columns('下单', model.createdText, width));
  if (model.redeemedText) push(columns('核销', model.redeemedText, width));
  // 核销人：短值（「张三」「店员扫码」）走右对齐，与上下两行日期列对齐；
  // 长值（「张三 · 南山旗舰店扫码」）右对齐会把标签吃掉，改折行。
  if (model.redeemedBy) {
    if (textWidth(model.redeemedBy) <= width - 8) push(columns('核销人', model.redeemedBy, width));
    else labeled('核销人', model.redeemedBy);
  }
  divider();
  if (model.giftCents > 0) {
    // 金额位数不定（¥38.00 到 ¥12,786.00），整句写死会随金额变宽，按行宽折。
    splitByWidth('赠消费券 ' + money(model.giftCents) + ' 已入账', width).forEach(line => push(line));
    divider();
  }
  // 只有存根联需要顾客签字：提货确认签在门店留底上，客户联不设签字区、也不需要经办人签字。
  if (stub) {
    // 声明拆两行：整句 16 个汉字正好 32 位，稍微的字距差就会被机器折成畸形。
    push('本人已核对商品与数量');
    push('并完成提货');
    // 签字与盖章各占一行，横线跟标签同行：58mm 上独立横线要占两行，写起来也没更宽。
    push(labeledLine('客户签字', width));
    push(labeledLine('门店盖章', width));
  }
  push(columns('取货日期', model.pickupDateText, width));
  divider();
  if (stub) {
    push('门店出货留底', 'center');
    push('不作客户凭证', 'center');
  } else {
    // 退换货条款不上票面：售后口径以平台公示为准，票面只留一句提示与客服电话。
    push('凭本单办理售后，请妥善保存', 'center');
    push('客服 ' + customerServicePhone, 'center');
  }
  return out;
}

// 飞鹅标签映射：只对整行做居中/放大，不做行内混排，避免列宽被字体变化打乱。
export const ticketTags = { 'big-center': ['<CB>', '</CB>'], center: ['<C>', '</C>'], bold: ['<BOLD>', '</BOLD>'] };

export function renderTicket(model, copy = 'customer', options = {}) {
  const rows = ticketLines(model, copy, options);
  const body = rows.map(row => {
    if (row.tag === 'qr') return '<QR>' + row.value + '</QR><BR>';
    if (row.tag === 'blank') return '<BR>';
    const [open, close] = ticketTags[row.tag] || ['', ''];
    return open + row.text + close + '<BR>';
  });
  const seq = Number(options.printSeq) || 0;
  if (seq > 1) body.push('<C>第 ' + seq + ' 次打印 ' + (options.printedText || ticketDateTime(new Date().toISOString())) + '</C><BR>');
  // 切刀按设备：显式给了就用给的，没给按纸型猜——58mm 小票机多数是手撕，80mm 多数带刀。
  const width = Number.isSafeInteger(options.lineWidth) && options.lineWidth > 0 ? options.lineWidth : paperLineWidth(options.paper);
  const cutter = options.cutter === undefined ? width >= 48 : Boolean(options.cutter);
  if (cutter) body.push('<CUT>');
  // 无切刀机型靠手撕：给一行撕纸提示，免得店员从中间扯断、把下一张的单号撕掉。
  else body.push('<C>' + tearLine(width) + '</C><BR>');
  return { content: body.join(''), lines: rows };
}

/**
 * 测试页：后台录完设备后先打这一张，验证 SN/KEY/联网/纸型是否都对。
 * 不含任何订单信息，打废了也不影响账。
 */
export function renderTestPage({ deviceName = '', sn = '', role = '', paper = ticketPaper, at = '', cutter } = {}) {
  const width = paperLineWidth(paper);
  const rule = '-'.repeat(width);
  const rows = [];
  const push = (text, tag = '') => rows.push({ text, tag });
  push('渔洲易选商城', 'big-center');
  push('打印机测试页', 'big-center');
  push('—— 测 试 页 ——', 'center');
  push(rule);
  push('能看清下面这一行，说明');
  push('SN、KEY、联网均正常。');
  push(rule);
  push(columns('设备', deviceName || '未命名设备', width));
  if (role) push(columns('角色', role, width));
  if (sn) push(columns('编号', sn, width));
  push(columns('纸型', paper + ' / ' + width + ' 位', width));
  push(columns('打印', ticketDateTime(at || new Date().toISOString()), width));
  push(rule);
  push('以下金额若被挤到下一行', 'center');
  push('就是纸型选错了。', 'center');
  push(columns('合计', money(0), width), 'bold');
  push(rule);
  push('客服 ' + customerServicePhone, 'center');
  const body = rows.map(row => {
    if (row.tag === 'blank') return '<BR>';
    const [open, close] = ticketTags[row.tag] || ['', ''];
    return open + row.text + close + '<BR>';
  });
  const cut = cutter === undefined ? width >= 48 : Boolean(cutter);
  if (cut) body.push('<CUT>');
  else body.push('<C>' + tearLine(width) + '</C><BR>');
  return { content: body.join(''), lines: rows };
}
