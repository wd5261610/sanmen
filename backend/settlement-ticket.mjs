/**
 * 套餐权益结算凭条（58mm 热敏小票）。
 *
 * 定位要说清楚：**这张条子不是正式财务凭证**。
 *   - 热敏纸放半年就字迹发白，做账存不住；
 *   - 58mm 只有 32 个半角位，装不下逐条核销明细和双方签章；
 * 它的用途是「现场核对 + 当场签收」：合作方核完把条子拿走，单号与后台 A4 结算单一致，
 * 回办公室拿 A4 盖章件做账。票面因此必须写明「以 A4 盖章件为准」，否则日后容易扯皮。
 */
import { columns, money, tearLine, ticketTags, ticketDateTime, splitByWidth, textWidth, customerServicePhone, paperLineWidth } from './print-ticket.mjs';

const MAX_KINDS = 5;
const MAX_LINES = 10;
/** 标签列固定 9 位（8 位标签 + 1 位分隔）：columns 只截左文，「结算周期」会被截成「结算周」 */
const LABEL_WIDTH = 9;

/**
 * 标签 + 值。标签完整保留，值放不下就折行并与值列对齐。
 *
 * 不能直接用 columns：它为了保住右侧金额会截掉左侧标签，标签被截成
 * 「结算周」这种半截词，合作方看票会以为是别的字段。
 */
function labelRow(label, value, width) {
  const text = String(value ?? '');
  const room = Math.max(1, width - LABEL_WIDTH);
  const [first, ...rest] = splitByWidth(text, room);
  const gap = ' '.repeat(Math.max(1, LABEL_WIDTH - textWidth(label)));
  return [label + gap + first, ...rest.map(row => ' '.repeat(LABEL_WIDTH) + row)];
}

/**
 * 结算周期。同年省略后半段的年份：「2026-11-01 ~ 11-26」比「2026-11-01 至 2026-11-26」
 * 少 6 位，在 32 位票面上正好不必折行；跨年才写全年份。
 */
function periodLabel(start, end) {
  const a = String(start || ''), b = String(end || '');
  if (!a && !b) return '';
  if (!b) return a;
  if (!a) return b;
  return a.slice(0, 4) === b.slice(0, 4) ? a + ' ~ ' + b.slice(5) : a + ' ~ ' + b;
}

/**
 * 权益行：`酒店床位 2 次 × ¥300.00` 在 32 位里放不下，columns 会把单价截成「¥300.」
 * —— 票面上出现半个金额比不显示更糟，合作方会照着错数字对账。
 * 因此按「全写 → 省略『次』 → 只留次数」三级降级，任何一级都保证金额完整。
 */
function kindRow(kind, width) {
  const times = Number(kind.count) || 0;
  const amount = money(kind.amountCents || 0);
  const hasPrice = Number.isInteger(kind.priceCents) && kind.priceCents >= 0;
  const unit = hasPrice ? money(kind.priceCents) : '';
  const name = String(kind.kindName || '');
  const candidates = [
    hasPrice ? name + ' ' + times + '次×' + unit : '',
    hasPrice ? name + ' ' + times + '次@' + unit : '',
    name + ' ' + times + ' 次',
    name + '×' + times
  ].filter(Boolean);
  const pick = candidates.find(text => textWidth(text) + 1 + textWidth(amount) <= width) || String(times) + ' 次';
  return columns(pick, amount, width);
}

/** 结算凭条的票面行（与渲染分开，测试直接对这些行断言即可） */
export function settlementTicketLines(settlement, options = {}) {
  const width = paperLineWidth(options.paper);
  // 默认只出 1 张：一单一张交给合作方当场签收，存根用 A4 盖章件
  const copies = Math.max(1, Math.min(3, Number(options.copies) || 1));
  const copy = Math.min(copies, Math.max(1, Number(options.copy) || 1));
  const includeLines = Boolean(options.includeLines);
  const rule = '-'.repeat(width);
  const rows = [];
  const push = (text, tag = '') => rows.push({ text, tag });

  push('渔洲易选商城', 'big-center');
  push('权益核销结算凭条', 'big-center');
  // 只有多联时才标联次；单联打「第 1 联 / 共 1 联」只会让人以为漏打了
  if (copies > 1) push('第 ' + copy + ' 联 / 共 ' + copies + ' 联', 'center');
  push(rule);
  for (const row of labelRow('单号', settlement.no || '', width)) push(row);
  for (const row of labelRow('核销点', settlement.venueName || '', width)) push(row);
  if (settlement.venueTypeName) for (const row of labelRow('场所类型', settlement.venueTypeName, width)) push(row);
  for (const row of labelRow('结算周期', periodLabel(settlement.start, settlement.end), width)) push(row);
  for (const row of labelRow('开单时间', ticketDateTime(settlement.createdAt), width)) push(row);
  push(rule);

  const kinds = (settlement.kinds || []).filter(kind => Number(kind.count) > 0);
  if (!kinds.length) {
    // 老单据没有 kinds 字段：只给总次数和总金额，不编造分类
    push(columns('核销次数', String(settlement.count || 0) + ' 次', width));
  }
  for (const kind of kinds.slice(0, MAX_KINDS)) push(kindRow(kind, width));
  if (kinds.length > MAX_KINDS) push('（另 ' + (kinds.length - MAX_KINDS) + ' 类见 A4 件）', 'center');
  push(rule);
  push(columns('合计', money(settlement.amountCents || 0), width), 'bold');
  if (settlement.amountWords) {
    for (const row of splitByWidth('大写 ' + settlement.amountWords, width)) push(row);
  }
  push(columns('核销笔数', String(settlement.count || 0) + ' 次', width));

  if (includeLines && (settlement.lines || []).length) {
    push(rule);
    push('核销明细', 'center');
    for (const line of settlement.lines.slice(0, MAX_LINES)) {
      const when = ticketDateTime(line.at).slice(5, 10);
      push(columns(when + ' ' + (line.kindName || '') + '×' + line.qty, money(line.amountCents || 0), width));
    }
    if (settlement.lines.length > MAX_LINES) push('（共 ' + settlement.lines.length + ' 条，余见 A4 件）', 'center');
  }

  push(rule);
  push('合作方确认：');
  push(' ', 'blank');
  push('签字／盖章：____________');
  push('日期：    年   月   日');
  push(rule);
  push('本凭条仅作核销明细确认，', 'center');
  push('正式结算以 A4 盖章结算单为准，', 'center');
  push('两单单号一致方可对账。', 'center');
  push(rule);
  push('客服 ' + customerServicePhone, 'center');
  return { lines: rows, width, copies, copy };
}

/** 渲染成飞鹅指令串；每联之间走切刀（没有切刀就撕纸线）。默认 1 联，传 copies 才多联 */
export function renderSettlementTicket(settlement, options = {}) {
  const width = paperLineWidth(options.paper);
  const copies = Math.max(1, Math.min(3, Number(options.copies) || 1));
  const cutter = options.cutter === undefined ? width >= 48 : Boolean(options.cutter);
  const body = [];
  for (let copy = 1; copy <= copies; copy += 1) {
    const { lines } = settlementTicketLines(settlement, { ...options, copy, copies });
    for (const row of lines) {
      if (row.tag === 'blank') { body.push('<BR>'); continue; }
      const [open, close] = ticketTags[row.tag] || ['', ''];
      body.push(open + row.text + close + '<BR>');
    }
    if (copy < copies) {
      if (cutter) body.push('<CUT>');
      else body.push('<C>' + tearLine(width) + '</C><BR>');
    }
  }
  body.push(cutter ? '<CUT>' : '<C>' + tearLine(width) + '</C><BR>');
  return { content: body.join(''), copies };
}
