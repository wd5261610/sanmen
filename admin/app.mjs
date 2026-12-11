import { paymentRatioHTML, paymentFields, installProductSaleEditor, canConfigurePayment, refreshPaymentFields } from './product-sale.mjs';
import { productImagesField, readProductImages, productMainImagesField, readProductMainImages, refreshProductImages, installProductImages, installSkuGalleries, skuMainImagesField, skuDetailImagesField } from './product-media.mjs';
import { accountText } from './account-format.mjs';
import { submittedDetails } from './submitted-details.mjs';
import { installPasswordChange } from './account-password.mjs';
import { createOfflineWorkspace } from '../platform/offline-stores.mjs';
import { createPackageConsole } from './packages.mjs';
import { createDecorConsole } from './discover-decor.mjs';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let schema, me, merchantAlerts = null, route = 'dashboard', page = 1, search = '', filter = '', trash = false, record, editKind, orderId, uploadingField, toastTimer, loadSequence = 0;
// 当前账号可写的模块（服务端 me.writableRoutes 给）。null 表示不限，管理员就是这种。
let writableRoutes = null;
const moduleReadOnly = () => Array.isArray(writableRoutes) && !writableRoutes.includes(route);
const specialTitles = { dashboard: '控制台', publish: '发布宝贝', products: '出售中的宝贝', stock: '仓库中的宝贝', orders: '商品订单', groupOrders: '拼团订单', refunds: '退款管理', attachments: '图片空间', ledger: '商家对账单', audit: '操作日志', stores: '线下门店经营', groupWorkbench: '抽奖工作台', packageConsole: '核销对账与账号' };
const kindFor = () => ['publish', 'stock'].includes(route) ? 'products' : route;
const extraLabels = { paymentRatio: '支付比例', id: 'ID', createdAt: '创建时间', updatedAt: '更新时间', memberName: '会员', total: '订单金额', orderId: '关联订单', amount: '金额', type: '业务类型', reason: '申请原因', action: '操作', target: '对象', name: '名称', state: '状态', status: '状态', source: '来源' };
const stateLabels = { normal: '正常', hidden: '隐藏', pending: '待处理', refunding: '退款处理中', 'awaiting-supplier': '等待供应商审核', 'supplier-rejected': '供应商拒绝', approved: '已同意', rejected: '已拒绝', success: '已成团', failed: '未成团', goods: '商品订单', refund: '退款', reduction: '满减券', discount: '折扣券', postage: '包邮券', home: '首页', discover: '好物优选', catalog: '专区商品', store: '线下门店', featured: '精选服务', life: '生活服务' };
// 供应链代发的「对方走到哪一步」：状态值写在 backend/supplier-order.mjs 的 supplierOrder.status
const supplierStatusLabels = { submitting: '提交中', submitted: '已下单·待对方确认', paid: '对方待发货', shipped: '对方已发货', received: '对方已签收', 'needs-manual': '需人工处理', failed: '提交失败', 'submitted-uncertain': '单号待核对' };
/**
 * 是不是供应链代发单（全境云发货）。
 * 代发单货不在我们自己仓里，面单由供应商那边出，后台**不打单**：
 *   - 服务端 pushOrderToFhd 有同一道闸，前端藏按钮只是少一次点空；
 *   - 单号由对账任务 syncSupplierOrder 回传后自动转「已发货」，不用手工填。
 * 列表接口会带 supplier 布尔标记；详情接口返回原始订单，用 supplierOrder 兜底判断。
 */
const isSupplierRow = row => Boolean(row) && (row.supplier === true || Boolean(row.supplierOrder));
/**
 * 已推送风火递、但面单号还没回传的单。
 *
 * 这类单 state 仍是 shipping（待发货），因为「已发货」必须带运单号 —— 微信发货上报
 * 没有单号会被驳回，小程序端会一直显示待发货，事后还得人工补。所以状态没错，
 * 错的是它看起来跟「一次都没点过发货」一样，商家会以为按钮失灵。
 *
 * 列表里单独标出来，并把按钮从「发货」改成「补单号」：再推一次不会出新号
 * （风火递对 tradeId 去重），只能等打单电脑取号，或者手工填单号直接发。
 */
const awaitingWaybill = row => Boolean(row) && row.state === 'shipping'
  && Boolean(row.fhd?.pushedAt) && !row.trackingNo && !row.express?.waybillId;
async function api(url, method = 'GET', data, scope = 'admin') {
  const response = await fetch('/api/' + scope + '/' + url, { method, headers: { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) { if (response.status === 401) showLogin(); throw new Error(result.message || '请求失败'); }
  return result.data;
}
function toast(message) { $('#toast').textContent = message; $('#toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').hidden = true, 3500); }
function showLogin() { $('#app').hidden = true; $('#login').hidden = false; }
installPasswordChange({ onSignedOut: showLogin });
const productSale = installProductSaleEditor({ api, esc, onSaved: async message => { toast(message); await render(); }, onError: e => toast(e.message) });
installProductImages({ upload: base64 => api('upload', 'POST', { base64 }), toast });
installSkuGalleries({ upload: base64 => api('upload', 'POST', { base64 }), toast });
const offlineWorkspace = createOfflineWorkspace({ api: (url, method, data, scope = 'platform') => api(url, method, data, scope), esc, toast, refresh: render, initialTab: 'stores', subtitle: '商家与总后台共用门店资料、商品、订单和经营记录' });
const packageConsole = createPackageConsole({ api, esc, toast });
const decorConsole = createDecorConsole({ api, esc, toast });
$('#entity-form').addEventListener('change', e => { if (e.target.name === 'placement' && editKind === 'products') refreshPaymentFields(e.currentTarget, record, esc); });
const icon = name => `<span class="nav-icon"><svg viewBox="0 0 24 24"><path d="${({ dashboard: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z', orders: 'M6 3h12v18H6z M9 8h6 M9 12h6 M9 16h4', goods: 'M4 8h16v13H4z M8 8V6a4 4 0 018 0v2', categories: 'M8 5h13 M8 12h13 M8 19h13 M3 4h1v2H3z M3 11h1v2H3z M3 18h1v2H3z', shop: 'M3 9l2-6h14l2 6v3H3z M5 12v9h14v-9 M9 21v-7h6v7', groups: 'M9 4a3 3 0 110 6 3 3 0 010-6 M17 5a3 3 0 110 6 M2 21v-3a7 7 0 0114 0v3 M17 14a6 6 0 015 6', video: 'M3 6h13v12H3z M16 10l5-3v10l-5-3', activity: 'M12 3l3 6 6 1-5 5 1 6-5-3-5 3 1-6-5-5 6-1z', coupon: 'M3 7h18v4a2 2 0 000 4v3H3v-3a2 2 0 000-4z M15 7v11', logistics: 'M3 6h11v12H3z M14 11h4l3 4v3h-7 M6 18a2 2 0 110 4 2 2 0 010-4 M17 18a2 2 0 110 4 2 2 0 010-4', finance: 'M3 6h18v15H3z M3 6V3h15 M16 11h5v5h-5z', settings: 'M12 7a5 5 0 110 10 5 5 0 010-10 M12 2v5 M12 17v5 M2 12h5 M17 12h5 M5 5l3 3 M16 16l3 3 M5 19l3-3 M16 8l3-3', phone: 'M6 2h12v20H6z M10 18h4' })[name] || 'M3 3h18v18H3z'}"/></svg></span>`;
function drawMenu() {
  const storeLink = schema.menu.flatMap(group => group.items).find(item => item[0] === 'stores');
  const menu = schema.menu.map(group => ({
    ...group,
    items: group.title === '店铺管理' && storeLink
      ? [storeLink, ...group.items.filter(item => item[0] !== 'stores')]
      : group.items.filter(item => item[0] !== 'stores')
  }));
  $('#menu').innerHTML = menu.map(group => `<details ${group.items.some(i => i[0] === route) ? 'open class="active"' : ''}><summary>${icon(group.icon)}${esc(group.title)}<span class="arrow">›</span></summary>${group.items.map(([id, name]) => `<a class="${route === id ? 'active' : ''}" href="#${id}">${esc(name)}</a>`).join('')}</details>`).join('');
}
const displayTime = v => v ? (String(v).endsWith('Z') ? new Date(v).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : String(v).replace('T', ' ')).slice(0, 16) : '—';
function heading(title, subtitle, action = '') { return `<div class="page-heading"><div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div>${action}</div>`; }
function empty(message = '暂无数据') { return `<div class="empty"><div class="empty-symbol">▤</div>${esc(message)}<p>这里显示当前电脑数据库中的记录</p></div>`; }
function alertBar() {
  if (!merchantAlerts) return '';
  const rows = merchantAlerts.rows || [];
  const messages = merchantAlerts.messages || [];
  if (!rows.length && !messages.length) return '';
  const items = [
    ...messages.map(text => `<div>${esc(text)}</div>`),
    ...rows.map(row => `<div>${esc(row.name)}${row.expiresAt ? '（有效期至 ' + esc(String(row.expiresAt).slice(0, 10)) + '）' : ''} <strong>${row.daysLeft < 0 ? '已过期 ' + Math.abs(row.daysLeft) + ' 天' : '剩 ' + row.daysLeft + ' 天'}</strong></div>`)
  ];
  return `<div class="info-bar warn" role="status"><strong>资质提醒</strong>${items.join('')}<div class="muted">请联系平台管理员提交续期材料，逾期未补会暂停店铺。</div></div>`;
}
function dashboard(s) {
  const cards = [['宝贝总数', s.goods, `出售中 ${s.selling} 款`, '▧'], ['订单总数', s.orders, '所有本地订单', '▤'], ['总金额', '¥ ' + s.amount.toFixed(2), splitSummary(s.breakdown), '¥'], ['会员总数', s.members, '本地会员资料', '♙']];
  const max = Math.max(1, ...s.trend.map(d => d.amount)); const coords = s.trend.map((d, i) => `${i * 100},${140 - d.amount / max * 120}`).join(' ');
  return heading('控制台', '欢迎回来，店铺的最新经营情况都在这里。', '<a class="button primary" href="#publish">＋ 发布宝贝</a>') + alertBar() + `<div class="stats-grid">${cards.map(([label, num, sub, sym]) => `<div class="stat-card"><span class="stat-label">${label}</span><div class="stat-number">${num}</div><span class="stat-sub">${sub}</span><span class="stat-symbol">${sym}</span></div>`).join('')}</div><div class="dashboard-row"><section class="panel"><div class="panel-title">近七日销售趋势<small>本地订单金额 / 元</small></div><div class="chart"><span class="chart-unit">¥ ${max.toFixed(0)}</span><svg viewBox="-5 -5 610 160" preserveAspectRatio="none"><defs><linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e74c3c" stop-opacity=".16"/><stop offset="1" stop-color="#e74c3c" stop-opacity=".02"/></linearGradient></defs>${[20, 60, 100, 140].map(y => `<path d="M0 ${y}H600" stroke="#edf1f4" stroke-dasharray="4 4"/>`).join('')}<polygon points="0,145 ${coords} 600,145" fill="url(#chart-fill)"/><polyline points="${coords}" fill="none" stroke="#e74c3c" stroke-width="2" vector-effect="non-scaling-stroke"/>${s.trend.map((d, i) => `<circle cx="${i * 100}" cy="${140 - d.amount / max * 120}" r="3" fill="white" stroke="#e74c3c"/>`).join('')}</svg><div class="chart-labels">${s.trend.map(d => `<span>${d.day.slice(5)}</span>`).join('')}</div></div></section><section class="panel"><div class="panel-title">订单待办<small>实时数据</small></div><div class="tasks"><button class="task" data-task="unpaid"><strong>${s.unpaid}</strong>待支付</button><button class="task" data-task="shipping"><strong>${s.shipping}</strong>待发货</button><a class="task" href="#stores"><strong>${s.pickup || 0}</strong>待自提</a><a class="task" href="#refunds"><strong>${s.refunds}</strong>售后申请</a><a class="task" href="#orders"><strong>${s.todayOrders}</strong>今日订单</a><a class="task" href="#orders"><strong>¥${s.todayAmount.toFixed(0)}</strong>今日总额</a><a class="task" href="#stock"><strong>${s.goods - s.selling}</strong>未上架宝贝</a></div></section></div><section class="panel"><div class="panel-title">最近订单<small><a href="#orders">查看全部 ›</a></small></div>${s.recent.length ? orderTable(s.recent) : empty('还没有订单 · 在小程序商品详情中提交一笔本地订单')}</section><div class="info-bar">当前为本机联调环境。商品、库存和订单已共用数据库；确认收款、退款与提现仅作本地记录，在线支付及真实资金服务待接入。</div>`;
}
function label(key, kind) { return schema.schemas[kind]?.fields.find(f => f.key === key)?.label || extraLabels[key] || key; }
function cell(row, key, kind) {
  const field = schema.schemas[kind]?.fields.find(f => f.key === key); const v = row[key];
  if (key === 'paymentRatio') return paymentRatioHTML(row, esc);
  if (key === 'reportingPoints') return esc(accountText(v || 0).replace(/\.0+$/, ''));
  if (key === 'image') return v ? `<img class="table-image" src="${esc(v)}" alt="">` : '<span class="muted">—</span>';
  if (key === 'name') return `<span class="item-name ${kind === 'products' ? 'product-table-name' : ''}">${esc(v)}</span><span class="item-id">${esc(row.id)}</span>`;
  if (key === 'status' || key === 'state') return `<span class="badge ${esc(v)}">${esc(field?.options?.[v] || schema.orderStates[v] || stateLabels[v] || v)}</span>`;
  if (['memberPrice', 'retailPrice', 'amount', 'total', 'groupPrice', 'firstFee', 'wallet'].includes(key)) return v === '' || v === undefined ? '待配置' : `<span class="money">¥ ${accountText(v)}</span>`;
  if (key.endsWith('At')) return esc(displayTime(v));
  return esc(field?.options?.[v] || stateLabels[v] || (Array.isArray(v) ? v.join(', ') : v) || '—');
}
function table(rows, kind, columns) {
  if (!rows.length) return empty(trash ? '回收站为空' : '暂无记录');
  return `<div class="table-wrap"><table><thead><tr>${columns.map(k => `<th>${esc(label(k, kind))}</th>`).join('')}<th>操作</th></tr></thead><tbody>${rows.map(row => `<tr>${columns.map(k => `<td>${cell(row, k, kind)}</td>`).join('')}<td>${schema.schemas[kind] ? `<div class="row-actions">${trash ? `<button data-restore="${esc(row.id)}">恢复</button>` : `<button data-edit="${esc(row.id)}">编辑</button>${kind === 'products' && canConfigurePayment(row) ? `<button data-payment="${esc(row.id)}">支付比例</button>` : ''}${kind === 'products' ? `<button data-toggle="${esc(row.id)}">${row.status === 'normal' ? '下架' : '上架'}</button>` : ''}<button class="danger" data-delete="${esc(row.id)}">删除</button>`}</div>` : kind === 'refunds' && row.status === 'pending' ? `<div class="row-actions"><button data-refund="approve" data-id="${esc(row.id)}">${row.refundMode === 'wechat' || row.refundError ? '重新退款' : '同意退款'}</button>${row.type === 'refund' ? `<button data-refund="partial" data-id="${esc(row.id)}" data-refund-order="${esc(row.orderId)}">部分退款</button>` : ''}<button data-refund="reject" data-id="${esc(row.id)}">拒绝</button></div>${row.refundError ? `<span class="refund-note">上次失败：${esc(row.refundError)}</span>` : ''}` : kind === 'refunds' && row.status === 'awaiting-supplier' ? `<div class="row-actions"><button data-refund="retry" data-id="${esc(row.id)}">强制退款</button></div><span class="refund-note">${row.refundError ? esc(row.refundError) : '已推送供应商审核，通过后自动退回买家'}</span>` : kind === 'refunds' && row.status === 'supplier-rejected' ? `<div class="row-actions"><button data-refund="retry" data-id="${esc(row.id)}">仍要退款</button></div><span class="refund-note">${esc(row.refundError || '供应商拒绝售后')}</span>` : kind === 'refunds' && row.status === 'refunding' ? `<div class="row-actions"><button data-refund="sync" data-id="${esc(row.id)}">查询退款结果</button><button data-refund="retry" data-id="${esc(row.id)}">重新发起</button><button data-refund="reconcile">全部对账</button></div>${row.refundError ? `<span class="refund-note">${esc(row.refundError)}</span>` : '<span class="refund-note">已提交'+(row.refundMode==='suixingpay'?'随行付':'微信')+'，等待到账</span>'}` : kind === 'refunds' && row.status === 'approved' && row.wechat ? `<span class="refund-note">原路退款单 ${esc(row.wechat.refundId || row.wechat.outRefundNo || '')}</span>` : '—'}</td></tr>`).join('')}</tbody></table></div>`;
}
const money = cents => '¥' + ((Number(cents) || 0) / 100).toFixed(2);
/**
 * 券额不带 ¥：抵扣券 / 消费券是平台记账单位，不是人民币，
 * 加上货币符号会让商家误以为是可直接提现的现金收入。
 */
const units = cents => ((Number(cents) || 0) / 100).toFixed(2);
/**
 * 三种支付方式各自成列时的整格输出。
 * 为 0 不写「¥0.00」而留短横：一行里三个 0 会盖住真正有钱的那一格；
 * 右对齐 + 等宽数字，商家上下扫一眼就能比对。
 * 只有现金列带 ¥，券列只写数字。
 */
const payCell = (cents, currency = true) => `<td class="num">${Number(cents)
  ? `<span class="money">${currency ? money(cents) : units(cents)}</span>`
  : '<span class="muted">—</span>'}</td>`;
/** 控制台卡片的副标题：把总额拆成现金 / 抵扣券 / 消费券三行。 */
function splitSummary(split) {
  if (!split || !split.paid) return '暂无已付款订单';
  return `现金 ${money(split.cashCents)}<br>抵扣券 ${units(split.voucherCents)} · 消费券 ${units(split.consumptionCents)}`;
}
/**
 * 三种支付方式的徽章：现金 / 抵扣券 / 消费券。
 * 未支付的单只写「未支付」，绝不能把冻结中的券显示成已收——那会让商家对账时多算一笔。
 */
function payChips(payment, emptyText = '未支付') {
  if (!payment || !payment.paid) return `<span class="pay-none">${esc(emptyText)}</span>`;
  const items = [['cash', '现金', payment.cashCents], ['voucher', '抵扣券', payment.voucherCents], ['consumption', '消费券', payment.consumptionCents]];
  const hit = items.filter(([, , cents]) => Number(cents) > 0);
  if (!hit.length) return '<span class="pay-none">免费 / 全额立减</span>';
  return hit.map(([cls, label, cents]) => `<span class="pay-chip ${cls}">${label} ${cls === 'cash' ? money(cents) : units(cents)}</span>`).join('');
}
/**
 * 商家对账单。「金额」列按订单金额口径显示 = 现金 + 抵扣券 + 消费券，
 * 跟右边三列天然对得上（渠道实收行原来只显示现金那一段，商家会以为券没收过）；
 * 没有拆分数据的老流水（提现、补贴等）退回显示流水金额，避免凭空变成 0。
 */
function ledgerTable(rows, payments) {
  if (!rows.length) return empty(trash ? '回收站为空' : '暂无记录');
  const amountCents = row => {
    const p = row.payment || {};
    const parts = (p.cashCents || 0) + (p.voucherCents || 0) + (p.consumptionCents || 0);
    return p.paid && parts !== 0 ? parts : Math.round((Number(row.amount) || 0) * 100);
  };
  const body = rows.map(row => {
    const p = row.payment || {};
    return `<tr><td class="ledger-name"><span class="item-name">${esc(row.name)}</span><span class="item-id">${esc(row.id)}</span></td><td class="order-ref">${esc(row.orderId || '—')}</td><td class="money num">${money(amountCents(row))}</td>${payCell(p.cashCents)}${payCell(p.voucherCents, false)}${payCell(p.consumptionCents, false)}<td>${esc(stateLabels[row.type] || row.type || '—')}</td><td>${esc(displayTime(row.createdAt))}</td></tr>`;
  }).join('');
  const footTotal = payments ? (payments.cashCents || 0) + (payments.voucherCents || 0) + (payments.consumptionCents || 0) : 0;
  const foot = payments
    ? `<tfoot><tr><td colspan="2">当前筛选共 ${payments.orders} 条 · 订单金额 = 现金 + 抵扣券 + 消费券</td><td class="num money">${money(footTotal)}</td><td class="num money">${money(payments.cashCents)}</td><td class="num money">${units(payments.voucherCents)}</td><td class="num money">${units(payments.consumptionCents)}</td><td colspan="2"></td></tr></tfoot>`
    : '';
  return `<div class="table-wrap"><table class="pay-table"><thead><tr><th>名称</th><th>关联订单</th><th class="num">订单金额</th><th class="num">现金</th><th class="num">抵扣券</th><th class="num">消费券</th><th>业务类型</th><th>创建时间</th></tr></thead><tbody>${body}</tbody>${foot}</table></div>`;
}
function orderTable(rows, payments) {
  // 表尾合计只统计已付款单：待支付单的券只是被冻结，算进来会让商家以为已经收过钱。
  const foot = payments
    ? `<tfoot><tr><td colspan="2">当前筛选：已付 ${payments.paid} 单${payments.unpaid ? ` · 未付 ${payments.unpaid} 单` : ''}</td><td class="num money">${money(payments.totalCents)}</td><td class="num money">${money(payments.cashCents)}</td><td class="num money">${units(payments.voucherCents)}</td><td class="num money">${units(payments.consumptionCents)}</td><td colspan="3"></td></tr></tfoot>`
    : '';
  return `<div class="table-wrap"><table class="pay-table"><thead><tr><th>订单号 / 商品</th><th>会员</th><th class="num">订单金额</th><th class="num">现金</th><th class="num">抵扣券</th><th class="num">消费券</th><th>订单状态</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${rows.map(r => `<tr><td><span class="item-name">${esc(r.id)}</span><span class="item-id">${esc(r.items.map(i => i.name + ' ×' + i.quantity).join(' / '))}</span></td><td>${esc(r.memberName)}</td><td class="money num">¥ ${r.total}${r.payment?.discountCents ? `<span class="pay-none">含立减 ${money(r.payment.discountCents)}</span>` : ''}</td>${payCell(r.payment?.cashCents)}${payCell(r.payment?.voucherCents, false)}${payCell(r.payment?.consumptionCents, false)}<td>${r.state === 'shipping' && r.fulfillment === 'pickup' ? '<span class="badge shipping">待自提</span>' : cell(r, 'state')}${awaitingWaybill(r) ? '<span class="item-id">已推打单 · 等面单出纸</span>' : ''}</td><td>${cell(r, 'createdAt')}</td><td><div class="row-actions"><button data-order="${esc(r.id)}">查看详情</button>${r.state === 'shipping' ? (r.fulfillment === 'pickup' ? `<button data-order="${esc(r.id)}">查看自提订单</button>` : isSupplierRow(r) ? '<span class="muted" style="font-size:11px">供应链直发</span>' : `<button class="button green" data-print="${esc(r.id)}">${awaitingWaybill(r) ? '补单号' : '发货'}</button>`) : ''}</div></td></tr>`).join('')}</tbody>${foot}</table></div>`;
}
function pager(data) { return `<div class="pager"><span>共 ${data.total} 条记录，每页 ${data.limit} 条</span><div><button data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button><span>${page} / ${Math.max(1, Math.ceil(data.total / data.limit))}</span><button data-page="${page + 1}" ${page * data.limit >= data.total ? 'disabled' : ''}>下一页</button></div></div>`; }
function toolbar(canEdit, kind) { return `<div class="toolbar"><button class="button" data-refresh>↻ 刷新</button>${canEdit ? '<button class="button green" data-add>＋ 添加</button>' : ''}${canEdit ? `<button class="button" data-trash>${trash ? '返回列表' : '回收站'}</button>` : ''}${!['attachments', 'audit'].includes(kind) ? `<a class="button" href="/api/admin/export?kind=${esc(kind)}" download>↓ 导出</a>` : ''}<form class="search" id="table-search"><input name="q" placeholder="搜索名称 / ID / 内容" value="${esc(search)}" aria-label="搜索记录"><button class="button" type="submit">搜索</button></form></div>`; }
function statusTabs(options) { return `<div class="tabs"><button data-filter="" class="${!filter ? 'active' : ''}">全部</button>${Object.entries(options).map(([id, name]) => `<button data-filter="${esc(id)}" class="${filter === id ? 'active' : ''}">${esc(name)}</button>`).join('')}</div>`; }
function fields(schemaDef, data) {
  return schemaDef.fields.map(f => {
    if (f.key === 'electronicPercent') return `<div data-product-payment-fields>${paymentFields(data, esc)}</div>`;
    // 这三个字段已在 paymentFields 里渲染（三币种 + 直推两段），不能再出普通输入框，否则会重复且互相覆盖。
    // 这四个字段已在 paymentFields 里渲染（让利比例 + 特惠套餐三项），不能再出普通输入框，否则会重复且互相覆盖。
    if (['rebateBps', 'consumptionPercent', 'boostPercentXfq', 'boostPercentCny'].includes(f.key)) return '';
    if (f.key === 'mainImages') return productMainImagesField(data.mainImages, esc);
    if (f.key === 'detailImages') return productImagesField(data.detailImages, esc);
    const val = data[f.key] ?? f.default ?? (f.type === 'select' ? Object.keys(f.options)[0] : f.type === 'number' ? 0 : '');
    const value = Array.isArray(val) ? val.join(',') : val;
    const attrs = `name="${esc(f.key)}" ${f.required ? 'required' : ''} ${f.readOnly || f.key === 'deduction' && data.placement === 'discover' ? 'readonly' : ''}`;
    // 动态选项：易货商户这类由业务模块维护的列表，等表单渲染完再异步填充。
    let control = f.type === 'select' && f.optionsKind ? `<select ${attrs} data-options-kind="${esc(f.optionsKind)}" data-selected="${esc(value)}">${Object.entries(f.options).map(([key, name]) => `<option value="${esc(key)}" ${String(value) === key ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>` : f.type === 'select' ? `<select ${attrs}>${Object.entries(f.options).map(([key, name]) => `<option value="${esc(key)}" ${String(value) === key ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>` : f.type === 'textarea' ? `<textarea ${attrs}>${esc(value)}</textarea>` : `<input ${attrs} type="${f.type === 'image' ? 'text' : f.type}" value="${esc(value)}" ${f.type === 'number' ? `min="${f.min ?? 0}" ${f.max !== undefined ? `max="${f.max}"` : ''} step="${f.integer ? 1 : '.01'}"` : ''}>`;
    if (f.type === 'image') control = `<div class="image-input">${control}<button type="button" class="button" data-upload-field="${esc(f.key)}">上传图片</button></div>`;
    if (f.key === 'details') control = submittedDetails(value) + `<textarea name="details" readonly hidden>${esc(value)}</textarea>`;
    return `<label class="field ${['textarea', 'image'].includes(f.type) ? 'wide' : ''}">${esc(f.label)}${f.required ? '<span class="required">*</span>' : ''}${control}${f.key === 'electronicPercent' ? '<small>仅特惠套餐使用此项。自营专区与好物优选的券比例由「让利比例 ÷ 2」自动推导，不填这里。下单后冻结，修改不影响已提交订单。</small>' : f.key === 'consumptionPercent' ? '<small>仅特惠套餐：**只用于内部计算，不影响买家能抵多少**。① 生成下单时的冻结快照；② 计算直推人转券基数（售价 × 该比例，2088/5088/9888 三档都填 40）。买家付款时消费券**全额优先抵扣**，账户有多少抵多少，抵不掉的才用现金，没有「必须凑满这个比例」的门槛。下单后冻结。</small>' : f.key === 'boostPercentXfq' ? '<small>仅特惠套餐：下级买了这款套餐并履约后，推荐人按订单金额的这个比例，用自己的算力积分即时兑成消费券。与「转抵扣券」合计不超过 30%。不填 = 不发。</small>' : f.key === 'boostPercentCny' ? '<small>仅特惠套餐：同上，但兑成抵扣券（普通会员按 50% 易货 / 50% 通用分桶）。两段合计不超过 30%。不填 = 不发。</small>' : f.key === 'rebateBps' ? '<small>好物优选与自营专区通用：让利 5%–35%（500–3500 基点，此处填基点）。让利额一分为二：一半自动转买家抵扣券，一半进推广奖励池（直推 25%、平台留存 75%）。</small>' : f.key === 'deduction' && data.placement === 'discover' ? '<small>优选抵扣显示额由会员价×抵扣券比例（让利÷2）计算，以小程序报价为准。</small>' : f.key === 'barterMerchantId' ? '<small>仅「易货专区」商品需要：选归属商户后，商品会先进入待登记核价，由中台登记核定价后才能上架。</small>' : f.key === 'proposedPriceYuan' ? '<small>仅「易货专区」需要：商家自报的人民币报价，平台线下议定后在中台登记为券标价（系统不校验零售价倍数）。</small>' : f.key === 'placement' && me?.role === 'merchant' ? '<small>新建商品或更换板块后进入「审核中」，平台审核通过才会出现在小程序；只改价格、库存、图片不会重新进审核。</small>' : f.type === 'image' ? '<small>可使用图片空间中的 /assets/ 路径，或上传本地图片。</small>' : ''}</label>`;
  }).join('');
}
// 动态下拉：易货商户列表来自中台「易货交易」，这里在弹窗打开后补齐选项。
async function fillDynamicOptions(form) {
  for (const select of form.querySelectorAll('[data-options-kind]')) {
    const kind = select.dataset.optionsKind, selected = select.dataset.selected || '';
    // 特惠套餐模板：只列启用的模板，留空表示用代码缺省模板（4 张券 / 2 晚床位 / 5 餐券 / 1 捕鱼券）
    if (kind === 'packageTemplates') {
      try {
        const rows = await api('packages/templates', 'GET', undefined, 'platform');
        select.innerHTML = '<option value="">（未绑定模板：不发放旅游券）</option>'
          + (rows || []).filter(row => row.status === 'normal').map(row => `<option value="${esc(row.id)}" ${String(selected) === String(row.id) ? 'selected' : ''}>${esc(row.name)}（${row.ticketCount} 张券 · ${row.bedNights} 晚床位 · ${row.mealCount} 餐券 · ${row.validDays} 天）</option>`).join('');
      } catch (error) {
        select.innerHTML = '<option value="">（读取套餐模板失败，可先在「特惠套餐 → 套餐模板」维护）</option>';
      }
      continue;
    }
    if (kind !== 'barterMerchants') continue;
    try {
      const rows = await api('barter/merchants');
      select.innerHTML = '<option value="">（非易货商品留空）</option>' + (rows || []).map(row => `<option value="${esc(row.id)}" ${String(selected) === String(row.id) ? 'selected' : ''}>${esc(row.name)}${row.status === 'active' ? '' : '（' + esc(row.statusLabel || row.status) + '）'}</option>`).join('');
    } catch (error) {
      // 岗位账号（供应链/运营）没有「易货交易」权限，读不到商户列表。
      // 此时必须保留商品原来的归属商户，否则下拉变空、保存时这条被清空直接被后端拒绝。
      select.innerHTML = selected
        ? `<option value="${esc(selected)}">（沿用原归属商户）</option>`
        : '<option value="">（读取易货商户失败，可直接在「易货交易」中台维护）</option>';
    }
  }
}
function skuHTML(skus) { return `<div class="form-section">商品规格</div><p class="muted" style="font-size:11px">不填写规格时使用主商品价格与库存。多规格库存由各规格合计，销售价须 ≥ 进货价 × 1.6。每档规格可单独配主图（最多5张，第一张为封面）和详情图：小程序里选中该规格时，顶部轮播与「产品详情」会整组切成这一档的图；没配的沿用商品主图和商品详情图。</p><div id="sku-rows">${skus.map(s => skuRow(s)).join('')}</div><button type="button" class="button" data-add-sku>＋ 添加规格</button>`; }
function skuRow(s = {}) {
  const image = esc(s.image || '');
  return `<div class="sku-row" data-sku-id="${esc(s.id || crypto.randomUUID())}"><input type="hidden" data-sku="image" value="${image}">${skuMainImagesField(s)}<input data-sku="name" placeholder="规格名称" value="${esc(s.name)}" required><input data-sku="price" type="number" min="0" step=".01" placeholder="价格" value="${esc(s.price ?? '')}" required><input data-sku="stock" type="number" min="0" step="1" placeholder="库存" value="${esc(s.stock ?? 0)}" required><input data-sku="sn" placeholder="编码" value="${esc(s.sn)}"><button type="button" data-remove-sku aria-label="删除规格">×</button>${skuDetailImagesField(s)}</div>`;
}
async function openEditor(id) {
  editKind = kindFor(); record = id ? await api(`entities/${editKind}/${encodeURIComponent(id)}`) : editKind === 'products' ? { placement: 'savings', category: '食品', shopId: 'local-main', freightId: 'default', rebateBps: 1000 } : {};
  $('#editor-title').textContent = (id ? '编辑' : '新增') + schema.schemas[editKind].title;
  $('#entity-form').innerHTML = `${!id ? '<label class="field">自定义 ID（选填，便于前端关联）<input name="id" pattern="[a-zA-Z0-9_-]{1,100}" placeholder="不填写则自动生成"></label><br>' : `<div class="muted" style="font-size:11px;margin-bottom:15px">ID：${esc(id)}</div>`}<div class="form-grid">${fields(schema.schemas[editKind], record)}</div>${editKind === 'products' ? skuHTML(record.skus || []) : ''}<div class="form-actions"><button class="button" type="button" data-close="editor">取消</button><button class="button primary" type="submit">保存资料</button></div>`;
  refreshProductImages($('#entity-form'));
  await fillDynamicOptions($('#entity-form'));
  $('#editor').showModal();
}
async function render() {
  const sequence = ++loadSequence;
  try {
    drawMenu(); let title = specialTitles[route] || schema.settingSchemas[route]?.title || (schema.schemas[kindFor()]?.title + '管理');
    $('#current-tab').textContent = title; $('#crumb').textContent = title;
    const kind = kindFor(); let html;
    // 抽奖工作台复用总后台的渲染代码，但用 embed=1 只取正文：不带总后台顶栏与侧边菜单，
    // 非抽奖板块（会员、财务、平台配置等）在嵌入页里也不可达。
    if (route === 'groupWorkbench') html = heading('抽奖工作台', '管理抽奖活动、场次、订单与开奖；规则改完立即对小程序生效。') + '<iframe title="抽奖工作台" src="/platform/?embed=1#groupWorkbench" style="width:100%;height:calc(100vh - 210px);min-height:620px;border:0;border-radius:8px;background:white"></iframe>';
    else if (route === 'dashboard') html = dashboard(await api('stats'));
    else if (route === 'stores') html = await offlineWorkspace.render();
    else if (route === 'packageConsole') html = await packageConsole.render();
    else if (route === 'discoverDecor') html = await decorConsole.render('discover');
    else if (route === 'barterDecor') html = await decorConsole.render('barter');
    else if (schema.settingSchemas[route]) {
      const value = await api('settings/' + route);
      html = heading(title, '保存后立即写入本地数据库。') + `<section class="panel form-card"><form id="settings-form"><div class="form-grid">${fields(schema.settingSchemas[route], value)}</div><div class="form-actions"><button class="button primary" type="submit">保存设置</button></div></form></section>`;
    } else if (route === 'publish') {
      html = heading('发布宝贝', '按基础信息、销售规格、图文详情和物流配置填写商品。') + '<section class="panel form-card"><p>发布的宝贝会同步到对应的小程序板块。</p><button class="button green" data-add>＋ 创建新宝贝</button></section>';
    } else {
      const query = new URLSearchParams({ page, limit: route === 'attachments' ? 24 : 10, q: search, status: filter, trash: trash ? '1' : '0' });
      if (route === 'orders' && filter === 'shipping') query.set('fulfillment', 'delivery');
      if (route === 'groupOrders') query.set('type', 'group');
      const endpoint = ['orders', 'groupOrders'].includes(route) ? 'orders' : ['audit', 'attachments'].includes(route) ? route : 'entities/' + kind;
      const data = await api(endpoint + '?' + query);
      html = heading(title, trash ? '回收站中的记录可以恢复。' : '管理当前店铺的数据，修改后与前端同步。');
      if (route === 'refunds') html += '<div class="info-bar">「同意退款」退整单，「部分退款」可按商品件数退。在线支付的订单会立即原路退回，其他订单仍为本地记账。退款是异步的：显示「退款处理中」时会由系统每 5 分钟自动对账，也可点「查询退款结果」「全部对账」手动收口。</div>';
      else if (['ledger', 'withdrawals'].includes(route)) html += '<div class="info-bar">此处处理本地记账和申请记录。尚未连接银行服务，不会产生实际资金划拨。</div>';
      if (['groups', 'groupProducts', 'activities', 'coupons', 'videos'].includes(route)) html += '<div class="info-bar">可维护活动与内容资料。阶梯成团结算、开奖、优惠结算和视频播放需继续接入对应业务服务。</div>';
      let tabs = ['orders', 'groupOrders'].includes(route) ? schema.orderStates : schema.schemas[kind]?.fields.find(f => f.key === 'status')?.options;
      html += '<section class="panel">' + (tabs ? statusTabs(tabs) : '') + toolbar(Boolean(schema.schemas[kind]), ['orders', 'groupOrders'].includes(route) ? 'orders' : kind);
      if (route === 'attachments') html += `<div style="padding:0 16px"><button class="button green" data-upload-field="">＋ 上传图片</button></div><div class="asset-grid">${data.rows.map(r => `<div class="asset"><img src="${esc(r.image)}" alt="${esc(r.name)}" loading="lazy"><span>${esc(r.name)}</span><button data-copy="${esc(r.image)}">复制图片路径</button></div>`).join('')}</div>`;
      else if (['orders', 'groupOrders'].includes(route)) html += data.rows.length ? orderTable(data.rows, data.payments) : empty('暂无订单');
      else if (route === 'ledger') html += ledgerTable(data.rows, data.payments);
      else html += table(data.rows, kind, schema.schemas[kind]?.columns || ({ refunds: ['name', 'amount', 'reason', 'status', 'createdAt'], ledger: ['name', 'orderId', 'amount', 'type', 'createdAt'], audit: ['name', 'action', 'target', 'createdAt'] })[route]);
      html += pager(data) + '</section>';
    }
    if (moduleReadOnly()) html = '<div class="info-bar"><strong>只读权限：</strong>当前账号在「' + esc((schema.menu.flatMap(g => g.items).find(i => i[0] === route) || [])[1] || route) + '」只能查看，保存、发货、删除等操作会被服务端拒绝。需要修改请联系管理员调整权限。</div>' + html;
    if (sequence === loadSequence) $('#view').innerHTML = html;
  } catch (error) { if (sequence === loadSequence) $('#view').innerHTML = `<div class="info-bar error">${esc(error.message)} <button class="button" data-refresh>重试</button></div>`; }
}
/**
 * 订单详情里的「供应链代发」一行。
 *
 * 代发单是「钱我们收、货供应商直发」，出了事客服只有看得到对方单号才能去对方后台查，
 * 否则只能凭手机号猜。所以这里固定露出：对方单号 / 对方状态 / 这单采购花了多少。
 * 只有真代发单（付款后写过 supplierOrder）才渲染，普通订单完全不受影响。
 */
function supplierShipPanel(row) {
  const so = row.supplierOrder || {};
  const status = supplierStatusLabels[so.status] || so.status || '';
  const tracking = row.trackingNo
    ? esc(row.carrier ? row.carrier + ' · ' : '') + esc(row.trackingNo)
    : '等供应商出库后自动回传';
  return '<div class="form-grid" style="margin-top:20px">'
    + '<div class="field">发货方式<strong>供应链代发 · 全境云</strong><span class="muted" style="display:block;font-size:11px">付款时已自动推送到供应链平台' + (so.submittedAt ? '（' + esc(displayTime(so.submittedAt)) + '）' : '') + '，由对方直接发货</span></div>'
    + '<div class="field">对方单号<strong>' + esc(so.orderSn || '待回填') + '</strong>' + (so.status ? '<span class="muted" style="display:block;font-size:11px">对方状态 ' + esc(status) + '</span>' : '') + '</div>'
    + '<div class="field" style="grid-column:1/-1">物流单号<strong>' + tracking + '</strong></div>'
    + '<div class="field" style="grid-column:1/-1"><span class="muted" style="font-size:12px">这类订单不用点「发货」，也不出快递面单：我们这边只在付款 10 分钟后出一张「备货单」留档（走平台总台机，仓库不用拣货）；对账任务每 5 分钟向全境云查物流，对方出库回传单号后订单自动转「待收货」并上报微信。</span></div>'
    + '</div>';
}
function supplierDetail(row) {
  const so = row.supplierOrder;
  if (!so) return '';
  const status = supplierStatusLabels[so.status] || so.status || '已提交';
  const line = (text, cls = 'muted') => text ? `<span class="${cls}" style="display:block;font-size:11px;line-height:1.6">${esc(text)}</span>` : '';
  const meta = [so.payAmount == null ? '' : '采购 ¥' + Number(so.payAmount).toFixed(2), so.remoteStatus ? '对方状态 ' + so.remoteStatus : '', so.submittedAt ? displayTime(so.submittedAt) + ' 提交' : ''].filter(Boolean).join(' · ');
  // 失败/待人工时把错误码和原因原样放出来，好让客服带着这段话去找供应商
  const note = [so.code ? '错误码 ' + so.code : '', so.message || so.syncError || ''].filter(Boolean).join(' · ');
  return `<div>供应链代发<strong>全境云 · ${esc(status)}</strong>${line(meta)}${note ? line(note, 'error') : ''}</div>`
    + `<div>对方单号<strong>${esc(so.orderSn || '待回填')}</strong>${line(so.batchOrderSn ? '批次 ' + so.batchOrderSn : '')}${line(so.returnSn ? '售后单 ' + so.returnSn : '')}</div>`;
}
async function orderDetail(id) {
  orderId = id; const row = await api('orders/' + encodeURIComponent(id));
  $('#detail-title').textContent = '订单详情 · ' + id;
  $('#detail-body').innerHTML = `<div>${row.state === 'shipping' && row.fulfillment === 'pickup' ? '<span class="badge shipping">待自提</span>' : cell(row, 'state')} <span class="muted" style="font-size:11px;margin-left:10px">本地订单</span></div><div class="detail-grid"><div>下单会员<strong>${esc(row.memberName)}</strong></div><div>订单总额<strong class="money">¥ ${row.total}（含运费 ¥ ${(row.freightCents / 100).toFixed(2)}）</strong></div><div>支付构成<strong class="pay-detail">${payChips(row.payment)}</strong>${row.payment?.discountCents ? `<span class="pay-none">随机立减 ${money(row.payment.discountCents)}</span>` : ''}</div>${Number(row.refundedCents || 0) > 0 ? `<div>已退款<strong class="money">¥ ${(row.refundedCents / 100).toFixed(2)}</strong></div>` : ''}<div>收货人<strong>${esc(row.address.name)} · ${esc(row.address.phone)}</strong></div><div>收货地址<strong>${esc(row.address.address)}</strong></div><div>创建时间<strong>${esc(row.createdAt.replace('T', ' ').slice(0, 19))}</strong></div><div>备注<strong>${esc(row.note || '—')}</strong></div><div>快递公司<strong>${esc(row.carrier || '—')}</strong></div><div>运单号<strong>${esc(row.trackingNo || '—')}</strong></div>${supplierDetail(row)}</div><div class="table-wrap"><table><thead><tr><th>商品</th><th>规格</th><th>单价</th><th>数量</th></tr></thead><tbody>${row.items.map(i => `<tr><td>${esc(i.name)}</td><td>${esc(i.skuName || '默认')}</td><td>¥ ${(i.unitCents / 100).toFixed(2)}</td><td>${i.quantity}</td></tr>`).join('')}</tbody></table></div>${row.state === 'shipping' && row.fulfillment !== 'pickup' ? (isSupplierRow(row) ? supplierShipPanel(row) : '<div class="form-grid" style="margin-top:20px"><label class="field">快递公司<select id="carrier"><option value="">加载中…</option></select></label><label class="field">运单号<input id="tracking" placeholder="留空 → 点「发货」由风火递自动取号出纸；手工填了单号则直接按此发货" value="' + esc(row.trackingNo || '') + '"></label><div class="field" id="express-actions" style="grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap;align-items:center">' + '<button type="button" class="button green" data-print="' + esc(row.id) + '">发货</button>' + (row.express?.waybillId ? '<button type="button" class="button" data-express="label">补打面单</button><button type="button" class="button" data-express="cancel">取消运单</button>' : '<button type="button" class="button" data-express="create">一键取号</button>') + (row.fhd && row.fhd.pushedAt ? '<span class="muted" style="font-size:12px">已推送风火递 ' + esc(String(row.fhd.pushedAt).slice(0,16).replace('T',' ')) + (row.fhd.waybillCode ? ' · 单号 ' + esc(row.fhd.waybillCode) : ' · 等待打单：请确认打单电脑上的风火递已开「自动打印」，或在上方直接填运单号后点「发货」') + '</span>' : '') + '<span class="muted" id="express-hint" style="font-size:12px"></span></div></div>') : ''}${row.express?.waybillId && row.state !== 'shipping' ? '<div class="form-grid" style="margin-top:20px"><div class="field">快递公司<strong>' + esc(row.express.deliveryName || row.carrier || '') + '</strong></div><div class="field">运单号<strong>' + esc(row.express.waybillId) + '</strong></div><div class="field" style="grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="button" data-express="label">打印面单</button><button type="button" class="button" data-express="track">查看物流轨迹</button></div></div>' : ''}<div class="form-actions">${row.state === 'unpaid' && !row.promotionGroupId ? '<button class="button" data-order-action="cancel">取消订单</button>' + (me.allowLocalPaymentRecording !== true || ['consumption-50-50','consumption-voucher-wechat-v1','discover-product-accounts','discover-voucher-wechat-v1','special-package-cash-v1'].includes(row.paymentPolicy?.model) ? (me.offlineTransfer?.enabled === true && row.paymentPolicy?.model === 'special-package-cash-v1' ? '<button class="button primary" data-order-action="confirm-payment" data-offline-transfer="1">线下转账收款</button>' : '') : '<button class="button primary" data-order-action="confirm-payment">确认本地收款</button>') : row.state === 'shipping' ? (row.fulfillment === 'pickup' ? '<a class="button primary" href="/platform/#offlineStores">前往商城自提核销</a>' : '') : row.state === 'receiving' ? '<button class="button" data-order-action="receive">登记收货</button>' : row.state === 'commenting' ? '<button class="button" data-order-action="complete">完成订单</button>' : ''}<button class="button" data-close="detail">关闭</button></div>`;
  if (!$('#detail').open) $('#detail').showModal();
  if (row.state === 'shipping' && row.fulfillment !== 'pickup') {
    hydrateCarrier(row).catch(error => { const hint = $('#express-hint'); if (hint) hint.textContent = error.message; });
  }
}
/**
 * 发货面板里的快递公司下拉。
 * 取不到列表就退回手工输入——发货是硬需求，不能因为微信接口抖动就发不出货。
 */
async function hydrateCarrier(row) {
  const select = $('#carrier'); if (!select) return;
  const hint = $('#express-hint');
  const fallback = message => {
    const input = document.createElement('input');
    input.id = 'carrier'; input.placeholder = '快递公司（手工填写）'; input.value = row.carrier || '';
    select.replaceWith(input);
    if (hint) hint.textContent = message;
  };
  let data;
  try { data = await api('shipping/express'); }
  catch (error) { fallback('快递接口不可用：' + error.message + '；可手工填写快递公司与单号后点「确认发货」'); return; }
  if (!data.ok || !data.list?.length) { fallback((data.provider === 'fhd' ? '风火递通道：' : '') + (data.reason || data.error || '快递接口未配置') + '；可手工填写快递公司与单号后点「确认发货」'); return; }
  select.innerHTML = '<option value="">请选择快递公司</option>' + data.list.map(c => '<option value="' + esc(c.id) + '" data-name="' + esc(c.name) + '">' + esc(c.name) + (c.canUseCash ? '（散单）' : '') + '</option>').join('');
  const target = row.express?.deliveryId || data.defaultDeliveryId || data.list[0].id;
  if (data.list.some(c => c.id === target)) select.value = target;
  // 只有「已绑定月结账号」或「支持散单现结」的快递才能在线取号；
  // 申通/中通这类只有月结通道的，未绑定时要把取号按钮禁掉，引导走手工填单。
  const describe = () => {
    const company = data.list.find(c => c.id === select.value);
    const bound = (data.accounts || []).find(a => a.deliveryId === select.value);
    const canIssue = Boolean(bound || company?.canUseCash);
    const create = document.querySelector('#express-actions [data-express="create"]');
    if (create) {
      create.disabled = !canIssue;
      create.title = canIssue ? '' : '该快递公司未绑定月结账号，无法在线取号';
    }
    if (!hint) return;
    if (data.sender?.complete === false) { hint.textContent = '寄件人信息没填全，取号会被拒绝：请到「物流与展示配置」补姓名、电话、地址'; return; }
    if (!select.value) { hint.textContent = '请选择快递公司；不支持在线取号的，直接手工填单号后点「确认发货」'; return; }
    if (bound) { hint.textContent = '当前使用绑定账号 ' + bound.bizId + '，面单余额 ' + bound.quota + ' 张'; return; }
    if (company?.canUseCash) { hint.textContent = '当前使用散单编码，运费现结给快递员'; return; }
    hint.textContent = (company?.name || '该快递') + ' 只支持月结账号，尚未绑定：请在右侧运单号框直接填写单号后点「确认发货」，物流轨迹照样能查。';
  };
  select.onchange = describe;
  describe();
}
/** 取号 / 面单 / 取消 / 轨迹：与订单动作分开，因为它们要调微信接口 */
async function expressAction(action) {
  if (!orderId) return;
  const base = 'orders/' + encodeURIComponent(orderId) + '/waybill';
  if (action === 'create') {
    const select = $('#carrier');
    const deliveryId = select?.value || '';
    if (!deliveryId) throw new Error('请先选择快递公司');
    const name = select.selectedOptions?.[0]?.dataset?.name || deliveryId;
    if (!confirm('向「' + name + '」取号并生成运单？取号后运单号立即写进订单，要改单需先取消运单。')) return;
    const result = await api(base, 'POST', { deliveryId });
    toast('已取号：' + result.express.waybillId + '（' + result.express.deliveryName + '）');
    await orderDetail(orderId);
    return;
  }
  if (action === 'cancel') {
    if (!confirm('取消这张运单？运单号作废，需要重新取号。')) return;
    await api(base, 'DELETE');
    toast('运单已取消');
    await orderDetail(orderId);
    return;
  }
  if (action === 'fhd') {
    if (!confirm('把这一单推送到风火递打单？推送后请到风火递 App/电脑端点打印，面单号会自动回传并转「已发货」。')) return;
    const result = await api('orders/' + encodeURIComponent(orderId) + '/fhd', 'POST', {});
    toast(result.message || '已推送到风火递');
    await orderDetail(orderId);
    return;
  }
  if (action === 'label') {
    const win = window.open('', '_blank');
    if (!win) throw new Error('浏览器拦截了打印窗口，请允许弹窗后重试');
    win.document.write('<p style="font:14px/1.6 sans-serif;padding:24px;color:#666">正在向快递公司取面单…</p>');
    try {
      const result = await api(base + '/label');
      // 风火递这类通道只回打印链接时不拼页面，直接跳过去让它在自己的打印视图里渲染
      if (!result.html && result.url) { win.location.href = result.url; return; }
      win.document.open(); win.document.write(result.html); win.document.close();
      setTimeout(() => { try { win.focus(); win.print(); } catch { /* 用户取消打印不算错 */ } }, 400);
    } catch (error) { try { win.close(); } catch { /* 忽略 */ } throw error; }
    return;
  }
  if (action === 'track') {
    const result = await api('orders/' + encodeURIComponent(orderId) + '/express');
    const lines = (result.nodes || []).map(n => n.typeName + '｜' + new Date(n.at * 1000).toLocaleString('zh-CN') + '\n' + n.text).join('\n\n');
    alert((result.carrier || result.deliveryName || '') + ' ' + result.waybillId + '\n\n' + (lines || '暂无轨迹，快递员揽收后才会有节点'));
    return;
  }
}
/**
 * 「发货」：商家后台唯一一个推进入履约的按钮，点一下就完成「打面单 + 转待收货」。
 *
 * 两条路径，按有没有运单号自动选：
 *   ① 已有运单号（手工填的 / 「一键取号」拿到的）→ 直接按这个号发货，立转「待收货」
 *   ② 没有运单号 → 推送风火递 → 那边「自动打印」取号出纸 → 发货回调写回单号
 *                → 订单自动转「待收货」，结算快照、微信发货上报一起走完
 *
 * 为什么 ② 不能当场转「待收货」：微信发货上报必须带运单号，
 * 没有号的「已发货」会让小程序端一直显示待发货，事后还要人工补。
 * 实测回调 35 秒左右回来，所以按钮上显示「发货中…」并轮询，拿到号才提示成功。
 *
 * 风火递对 tradeId 永久去重，同号重推只会更新旧单、不进待打印列表，
 * 想让自动打印重新取号必须换号（-R1），因此「已推过但没出号」时问一句。
 * 供应链代发单不出现这个按钮（付款时已自动推给供应链平台，货由对方直发）。
 */
async function shipOrder(id, button) {
  let order;
  try { order = await api('orders/' + encodeURIComponent(id)); }
  catch (error) { toast(error.message); return; }
  if (!order) { toast('订单不存在'); return; }
  if (['receiving', 'commenting', 'completed'].includes(order.state)) { toast('这单已经发货了，单号 ' + (order.trackingNo || '—')); return; }
  if (order.state !== 'shipping') { toast('只有「待发货」的订单需要发货'); return; }
  if (isSupplierRow(order)) { toast('供应链代发订单由供应链平台直发，这边不用发货；10 分钟后会自动出备货单留档'); return; }
  if (order.fulfillment === 'pickup') { toast('自提订单不用发货，让会员凭核销码提货'); return; }

  const carrierEl = $('#carrier');
  const typedCarrier = carrierEl?.selectedOptions?.[0]?.dataset?.name || carrierEl?.value || '';
  const typedTracking = ($('#tracking')?.value || '').trim();
  const knownTracking = typedTracking || order.express?.waybillId || order.trackingNo || '';
  const knownCarrier = typedCarrier || order.express?.deliveryName || order.carrier || '快递';

  const label = button ? button.textContent : '';
  if (button) { button.disabled = true; button.textContent = '发货中…'; }
  try {
    // ① 已有运单号 → 直接发货
    if (knownTracking) {
      await api('orders/' + encodeURIComponent(id) + '/ship', 'POST', { carrier: knownCarrier, trackingNo: knownTracking });
      toast('已发货：' + knownTracking + '，订单转「待收货」');
      return;
    }
    // ② 没有运单号 → 推送风火递取号出纸，等回调把单号写回来
    const pushed = Boolean(order.fhd?.pushedAt);
    if (pushed && !confirm('这单已经推送过，但还没收到面单号。\n换号重推（-R1）可以让风火递重新取号打印，继续吗？')) return;
    const result = await api('orders/' + encodeURIComponent(id) + '/fhd', 'POST', pushed ? { reissue: true } : {});
    toast(result.skipped ? '这单已经在风火递待打印列表里了' : '已推送打单，等快递面单出纸…');
    const waybill = await waitForWaybill(id);
    if (waybill) toast('已发货：' + waybill.trackingNo + '（' + (waybill.carrier || '快递') + '），订单转「待收货」');
    else toast('已推送，但两分钟内没收到单号。请检查打单电脑上的风火递是否开着「自动打印」；也可以手工填运单号后再点「发货」直接发货');
  } catch (error) {
    toast('发货失败：' + error.message);
  } finally {
    if (button) { button.disabled = false; button.textContent = label; }
    await render();
  }
}
/** 轮询订单，直到风火递通过发货回调把面单号写进来 */
async function waitForWaybill(id, { tries = 30, gap = 4000 } = {}) {
  for (let i = 0; i < tries; i++) {
    await new Promise(resolve => setTimeout(resolve, gap));
    try {
      const order = await api('orders/' + encodeURIComponent(id));
      if (order?.trackingNo) return order;
    } catch { /* 网络抖动不算失败，继续等 */ }
  }
  return null;
}
/** 部分退款：勾选商品与件数，金额由服务端按单价重算，前端只做预览 */
function partialSelection() {
  const rows = [...document.querySelectorAll('#refund-partial-body tr[data-pr-unit]')];
  const items = []; let cents = 0, qty = 0;
  for (const tr of rows) {
    const picked = tr.querySelector('[data-pr-pick]')?.checked;
    const max = Number(tr.dataset.prLeft || 0);
    const take = picked ? Math.max(0, Math.min(max, Math.floor(Number(tr.querySelector('[data-pr-qty]')?.value || 0)))) : 0;
    const sum = take * Number(tr.dataset.prUnit || 0);
    const cell = tr.querySelector('[data-pr-sum]');
    if (cell) cell.textContent = '¥ ' + (sum / 100).toFixed(2);
    if (take > 0) { items.push({ productId: tr.dataset.prProduct, skuId: tr.dataset.prSku || '', quantity: take }); cents += sum; qty += take; }
  }
  return { items, cents, qty };
}
function syncPartialTotal() {
  const body = $('#refund-partial-body'); if (!body) return;
  const { cents, qty } = partialSelection();
  const leftCents = Number(body.dataset.leftCents || 0), leftQty = Number(body.dataset.leftQty || 0);
  const full = qty > 0 && qty === leftQty;
  const total = $('#refund-partial-total');
  if (total) total.textContent = !qty ? '未选择商品' : full ? '整单退（含运费）：¥ ' + (leftCents / 100).toFixed(2) : '部分退款：¥ ' + (cents / 100).toFixed(2);
  const submit = $('[data-refund-submit]');
  if (submit) submit.disabled = !qty;
}
async function openPartialRefund(id, orderId) {
  const order = await api('orders/' + encodeURIComponent(orderId));
  const used = order.refundedItems || {};
  const rows = (order.items || []).map(item => {
    const key = String(item.productId) + '/' + String(item.skuId || '');
    return { ...item, key, left: Number(item.quantity || 0) - Number(used[key] || 0) };
  }).filter(row => row.left > 0);
  if (!rows.length) throw new Error('该订单商品已全部退款，没有可退件数');
  const leftCents = Math.max(0, order.totalCents - Number(order.refundedCents || 0));
  const leftQty = rows.reduce((n, row) => n + row.left, 0);
  $('#refund-partial-title').textContent = '部分退款 · ' + orderId;
  $('#refund-partial-body').innerHTML = `<p class="muted partial-hint">勾选要退的商品和件数，金额按商品单价自动计算；运费只在整单退时退回。在线支付的订单确认后会立即原路退回，不可撤销。</p>
    <div class="table-wrap"><table><thead><tr><th>退</th><th>商品</th><th>单价</th><th>可退</th><th>件数</th><th>小计</th></tr></thead><tbody>${rows.map(row => `<tr data-pr-unit="${row.unitCents}" data-pr-left="${row.left}" data-pr-product="${esc(row.productId)}" data-pr-sku="${esc(row.skuId || '')}"><td><input type="checkbox" data-pr-pick checked aria-label="退这件商品"></td><td>${esc(row.name)}${row.skuName ? ' · ' + esc(row.skuName) : ''}</td><td>¥ ${(row.unitCents / 100).toFixed(2)}</td><td>${row.left}</td><td><input type="number" data-pr-qty min="1" max="${row.left}" value="1" style="width:70px"></td><td data-pr-sum>—</td></tr>`).join('')}</tbody></table></div>
    <p id="refund-partial-total" class="refund-total"></p>
    <p class="muted partial-hint">订单总额 ¥ ${(order.totalCents / 100).toFixed(2)}（含运费 ¥ ${(order.freightCents / 100).toFixed(2)}），已退 ¥ ${(Number(order.refundedCents || 0) / 100).toFixed(2)}，剩余可退 ¥ ${(leftCents / 100).toFixed(2)}</p>
    <div class="form-actions"><button class="button" data-close="refund-partial">取消</button><button class="button primary" data-refund-submit="${esc(id)}">确认退款</button></div>`;
  const body = $('#refund-partial-body');
  body.dataset.leftCents = String(leftCents);
  body.dataset.leftQty = String(leftQty);
  if (!$('#refund-partial').open) $('#refund-partial').showModal();
  syncPartialTotal();
}
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  try {
    if (b.dataset.close) $('#' + b.dataset.close).close();
    else if ('refresh' in b.dataset) await render();
    else if ('add' in b.dataset) await openEditor();
    else if (b.dataset.edit) await openEditor(b.dataset.edit);
    else if (b.dataset.payment) await productSale.open(b.dataset.payment);
    else if (b.dataset.delete) { if (confirm('将这条记录移到回收站？可在回收站恢复。')) { await api(`entities/${kindFor()}/${encodeURIComponent(b.dataset.delete)}`, 'DELETE'); toast('已移到回收站'); await render(); } }
    else if (b.dataset.restore) { await api(`entities/${kindFor()}/${encodeURIComponent(b.dataset.restore)}/restore`, 'POST', {}); toast('已恢复'); await render(); }
    else if (b.dataset.toggle) await productSale.toggle(b.dataset.toggle, b);
    else if ('trash' in b.dataset) { trash = !trash; page = 1; await render(); }
    else if ('filter' in b.dataset) { filter = b.dataset.filter; page = 1; await render(); }
    else if (b.dataset.page) { page = Number(b.dataset.page); await render(); }
    else if (b.dataset.task) { location.hash = 'orders'; route = 'orders'; filter = b.dataset.task; page = 1; await render(); }
    else if (b.dataset.order) await orderDetail(b.dataset.order);
    else if (b.dataset.print) await shipOrder(b.dataset.print, b);
    else if (b.dataset.express) await expressAction(b.dataset.express);
    else if (b.dataset.orderAction) {
      const action = b.dataset.orderAction;
      // 线下大额转账通道：开关打开时，套餐全额现金单由这里录入转账凭证后记账。
      const offlineTransfer = b.dataset.offlineTransfer === '1';
      if (action === 'confirm-payment' && me.allowLocalPaymentRecording !== true && !offlineTransfer) throw new Error('当前运行模式已关闭本地确认收款，请通过真实支付渠道收款');
      let transferProof = '';
      if (offlineTransfer) {
        transferProof = String(prompt('请填写这笔线下转账的银行流水号或凭证号（必填，会写进订单与账目备查）', '') || '').trim();
        if (transferProof.length < 6) { if (transferProof) toast('凭证号至少 6 位，已取消'); return; }
      }
      if (action === 'confirm-payment' && !confirm(offlineTransfer ? '确认已收到客户线下转账并记账？钱未经过支付渠道，积分仍要在核销后才发放。' : '这只会确认本地订单记账，不会调用在线支付。继续？')) return;
      b.disabled = true;
      await api(`orders/${encodeURIComponent(orderId)}/${action}`, 'POST', { carrier: $('#carrier')?.selectedOptions?.[0]?.dataset?.name || $('#carrier')?.value, trackingNo: $('#tracking')?.value, ...(offlineTransfer ? { transferProof } : {}) });
      toast('订单状态已更新'); await orderDetail(orderId); await render();
    }
    else if (b.dataset.refund) {
      const action = b.dataset.refund;
      if (action === 'partial') { await openPartialRefund(b.dataset.id, b.dataset.refundOrder); return; }
      if (action === 'reconcile') {
        const r = await api('refund-reconcile', 'POST', { force: true });
        toast(`对账完成：检查 ${r.checked} 笔，确认到账 ${r.settled} 笔` + (r.failed ? `，查询失败 ${r.failed} 笔（下轮自动重试）` : '') + (r.stale?.length ? `，${r.stale.length} 笔超过 24 小时需人工核对` : ''));
        await render(); return;
      }
      const ask = action === 'reject' ? '拒绝该售后申请？'
        : action === 'sync' ? '现在向支付渠道（微信／随行付）查询该退款单的最新状态？'
          : action === 'retry' ? '重新发起原路退款？同一售后单复用原退款单号，不会重复退款。'
            : '同意退款？供应链代发的订单会先推送供应商审核，审核通过后才原路退回买家；其他在线支付订单立即原路退回。操作不可撤销。';
      if (!confirm(ask)) return;
      b.disabled = true;
      try {
        const saved = await api(`refunds/${encodeURIComponent(b.dataset.id)}/${action}`, 'POST', {});
        toast(saved?.status === 'awaiting-supplier'
          ? '已同意，等待供应商审核，通过后自动退回买家'
          : saved?.status === 'approved'
          ? (saved.refundMode === 'wechat' ? '已通过原路退款给买家' : '售后记录已更新')
          : saved?.status === 'refunding'
            ? (saved.refundError ? '退款未完成：' + saved.refundError : '原路退款处理中，稍后可点「查询退款结果」')
            : saved?.status === 'pending'
              ? '退款未完成' + (saved.refundError ? '：' + saved.refundError : '')
              : '售后记录已更新');
      } catch (error) { toast(error.message); }
      await render();
    }
    else if (b.dataset.refundSubmit) {
      const { items } = partialSelection();
      if (!items.length) throw new Error('请选择要退款的商品和件数');
      if (!confirm('确认退款？在线支付的订单会立即原路退回买家，操作不可撤销。')) return;
      b.disabled = true;
      const saved = await api(`refunds/${encodeURIComponent(b.dataset.refundSubmit)}/approve`, 'POST', { items });
      $('#refund-partial').close();
      toast(saved?.status === 'awaiting-supplier' ? '已同意，等待供应商审核，通过后自动退款'
        : saved?.status === 'approved' ? `已退款 ¥ ${(Number(saved.refundCents || 0) / 100).toFixed(2)}`
        : saved?.status === 'refunding' ? (saved.refundError ? '退款未完成：' + saved.refundError : '原路退款处理中，稍后可点「查询退款结果」')
          : '售后记录已更新');
      await render();
    }
    else if ('uploadField' in b.dataset) { uploadingField = b.dataset.uploadField; $('#upload-input').value = ''; $('#upload-input').click(); }
    else if (b.dataset.copy) { await navigator.clipboard.writeText(b.dataset.copy); toast('图片路径已复制'); }
    else if ('addSku' in b.dataset) $('#sku-rows').insertAdjacentHTML('beforeend', skuRow());
    else if ('removeSku' in b.dataset) b.closest('.sku-row').remove();
  } catch (error) { toast(error.message); b.disabled = false; }
});
document.addEventListener('submit', async e => {
  if (!['login-form', 'table-search', 'entity-form', 'settings-form'].includes(e.target.getAttribute('id'))) return;
  e.preventDefault(); const form = e.target; const button = form.querySelector('button[type="submit"]'); const data = Object.fromEntries(new FormData(form));
  try {
    if (button) button.disabled = true;
    if (form.getAttribute('id') === 'login-form') { $('#login-error').textContent = ''; await api('login', 'POST', data); form.password.value = ''; await boot(); }
    else if (form.getAttribute('id') === 'table-search') { search = data.q; page = 1; await render(); }
    else if (form.getAttribute('id') === 'entity-form') {
      if (editKind === 'products') {
        data.skus = [...form.querySelectorAll('.sku-row')].map(row => {
          const sku = { id: row.dataset.skuId, ...Object.fromEntries([...row.querySelectorAll('[data-sku]')].map(input => [input.dataset.sku, input.value])) };
          // 规格主图/详情图在表单里是 JSON 字符串（隐藏域），提交前还原成数组
          if (typeof sku.mainImages === 'string') { try { sku.mainImages = JSON.parse(sku.mainImages || '[]'); } catch { sku.mainImages = []; } }
          if (typeof sku.detailImages === 'string') { try { sku.detailImages = JSON.parse(sku.detailImages || '[]'); } catch { sku.detailImages = []; } }
          return sku;
        });
        data.detailImages = readProductImages(form); data.mainImages = readProductMainImages(form);
      }
      // 让利比例在表单里以百分比填写（paymentFields），提交前换算成基点；券/现金比例由后端按「让利 ÷ 2」派生
      if (editKind === 'products' && data.rebatePercent !== undefined && data.rebatePercent !== '') { data.rebateBps = Math.round(Number(data.rebatePercent) * 100); delete data.rebatePercent; }
      if (editKind === 'products' && record.imageHeight) data.imageHeight = record.imageHeight;
      if (record.version) data.version = record.version;
      await api('entities/' + editKind + (record.id ? '/' + encodeURIComponent(record.id) : ''), record.id ? 'PUT' : 'POST', data);
      $('#editor').close(); toast('资料已保存，前端同步生效'); if (route === 'publish') location.hash = 'products'; else await render();
    } else if (form.getAttribute('id') === 'settings-form') { await api('settings/' + route, 'PUT', data); toast('设置已保存'); if (route === 'shop') { me.shop = data; $('#shop-title').textContent = data.shopname; $('#sidebar-shop').textContent = data.shopname; } }
  } catch (error) { if (form.getAttribute('id') === 'login-form') $('#login-error').textContent = error.message; else toast(error.message); } finally { if (button) button.disabled = false; }
});
// 部分退款弹窗里的勾选与件数变化，实时刷新小计与提交按钮
document.addEventListener('change', e => { if (e.target.closest('#refund-partial-body')) syncPartialTotal(); });
document.addEventListener('input', e => { if (e.target.closest('#refund-partial-body')) syncPartialTotal(); });
$('#upload-input').addEventListener('change', async () => {
  const file = $('#upload-input').files[0]; if (!file) return;
  try { if (file.size > 8 * 1024 * 1024) throw new Error('图片需小于 8MB'); const base64 = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result.split(',')[1]); r.onerror = reject; r.readAsDataURL(file); }); const result = await api('upload', 'POST', { base64 }); if (uploadingField) { const input = $('#entity-form').elements[uploadingField] || $('#settings-form')?.elements[uploadingField]; if (input) input.value = result.url; } else await render(); toast('图片已上传'); } catch (error) { toast(error.message); }
});
$('#menu-search').addEventListener('input', e => { const q = e.target.value.trim(); $('#menu').querySelectorAll('details').forEach(d => { d.hidden = q && !d.textContent.includes(q); if (q) d.open = true; }); });
$('#collapse').addEventListener('click', () => document.body.classList.toggle('collapsed'));
$('#logout').addEventListener('click', async () => { try { await api('logout', 'POST', {}); showLogin(); } catch (error) { toast(error.message); } });
window.addEventListener('hashchange', () => { const next = location.hash.slice(1) || 'dashboard'; if (schema && !schema.menu.some(g => g.items.some(i => i[0] === next))) { location.replace('#' + route); return; } if (route === next) return; route = next; page = 1; search = ''; filter = route === 'stock' ? 'hidden' : route === 'products' ? 'normal' : ''; trash = false; render(); });
async function boot() {
  try { me = await api('me'); if (me.role === 'viewer') { location.replace('/platform/'); return; } schema = await api('schema');
    // 商家账号登录后拉一次自己店铺的资质到期提醒；管理员（shopId 为空）不拉
    merchantAlerts = me.shopId ? await api('merchant/alerts').catch(() => null) : null;
    writableRoutes = Array.isArray(me.writableRoutes) ? me.writableRoutes : null; $('#login').hidden = true; $('#app').hidden = false; $('#shop-title').textContent = me.shop.shopname; const platformLink = document.querySelector('.top-right a[href="/platform/"]'); if (platformLink) platformLink.hidden = !['admin', 'viewer'].includes(me.role); $('#sidebar-shop').textContent = me.shop.shopname; $('#account-name').textContent = me.username; // 默认落到菜单里的第一项：自定义权限的账号可能没有「控制台」，硬跳 dashboard 会直接 403
    const firstRoute = schema.menu[0]?.items[0]?.[0] || 'dashboard'; route = location.hash.slice(1) || firstRoute; if (!schema.menu.some(g => g.items.some(i => i[0] === route))) route = firstRoute; filter = route === 'stock' ? 'hidden' : route === 'products' ? 'normal' : ''; await render(); } catch (error) { showLogin(); }
}
await boot();
