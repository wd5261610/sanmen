import { createPickupWorkspace } from './pickup.mjs';
import { createOfflineFinance } from './offline-finance.mjs';
export function createOfflineWorkspace({ api, esc, toast, refresh, initialTab = 'reports', subtitle = '平台统一维护 · 小程序与后台共用实际本地记录' }) {
  const pickup = createPickupWorkspace({ api, esc, toast, refresh });
  const finance = createOfflineFinance({ api, esc, toast, refresh });
  let workspace, report, tab = initialTab, editing = null, actionOrder = null, running = false, reportPage = 1;
  const date = value => new Date(value).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const today = () => date(Date.now());
  const filters = { start: today().slice(0, 7) + '-01', end: today(), storeId: '', productId: '', groupBy: 'store', basis: 'created', status: '', q: '' };
  const statusNames = { unpaid: '待付款', paid: '待核销', redeemed: '已核销', refund_pending: '退款审核中', refunding: '退款处理中', refunded: '已退款', cancelled: '已取消', expired: '已过期' };
  const basisNames = { created: '下单记录', paid: '付款记录', redeemed: '核销记录', pending: '未核销存量', refunded: '退款记录', gifted: '赠券记录' };
  const money = cents => (cents / 100).toFixed(2);
  const voucher = units => (units / 10000).toFixed(4).replace(/0+$/, '').replace(/\.$/, '') || '0';
  const label = (name, field) => `<label>${name}${field}</label>`;
  const input = (name, value = '', extra = '') => `<input name="${name}" value="${esc(value)}" ${extra}>`;
  const select = (name, rows, selected, empty) => `<select name="${name}">${empty === undefined ? '' : `<option value="">${esc(empty)}</option>`}${rows.map(([id, text]) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select>`;
  const shopOptions = () => workspace.stores.map(row => [row.id, row.name]);
  const imagePicker = value => `<label>图片（可选）${input('image', value || '', 'type="hidden"')}<input type="file" accept="image/png,image/jpeg,image/webp" data-off-upload><img class="off-image-preview" data-off-image-preview src="${esc(value || '/assets/brand-yuzhou.png')}" alt="当前图片"></label>`;
  const productOptions = () => workspace.products.filter(row => !filters.storeId || row.storeId === filters.storeId).map(row => [row.id, row.name]);
  const memberName = id => { const m = workspace.members.find(m => m.id === id); return m ? m.name + ' / ' + m.memberId : id; };
  const storeName = id => workspace.stores.find(row => row.id === id)?.name || id;
  const header = (title, description, button = '') => `<div class="heading"><div><h1>${title}</h1><p>${description}</p></div>${button}</div>`;
  const empty = (columns, title) => `<tr><td colspan="${columns}" class="off-empty">${title}</td></tr>`;
  const table = (headers, body) => `<div class="off-table-scroll" tabindex="0" role="region" aria-label="报表或管理表格，可左右滚动"><table><thead><tr>${headers.map(value => `<th>${value}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  const metric = (key, title, item, note, color = '') => `<button class="off-metric ${color} ${filters.basis === key ? 'selected' : ''}" data-off-basis="${key}" data-off-metric="${key}"><span>${title} ↗</span><strong>${item.orders}<small>笔</small></strong><p>${item.quantity} 份商品</p><small>${note}</small></button>`;
  function reports() {
    const m = report.metrics, max = Math.ceil(Math.max(2, ...report.trend.flatMap(row => [row.paid, row.redeemed])) / 2) * 2, step = 580 / Math.max(1, report.trend.length);
    const chart = `<svg viewBox="0 0 650 190" role="img" aria-label="付款与核销订单趋势">${[0, .5, 1].map(n => `<path d="M36 ${155 - n * 130}H630" stroke="#e4ebf2" stroke-dasharray="4 4"/><text x="25" y="${160 - n * 130}" text-anchor="end">${max * n}</text>`).join('')}${report.trend.map((row, index) => { const x = 42 + step * index, width = Math.min(14, step * .32); return `<g><title>${esc(row.label)} 付款${row.paid}笔/核销${row.redeemed}笔</title><rect x="${x}" y="${155 - row.paid / max * 130}" width="${width}" height="${row.paid / max * 130}" fill="#3c8dbc"/><rect x="${x + width + 1}" y="${155 - row.redeemed / max * 130}" width="${width}" height="${row.redeemed / max * 130}" fill="#62a88c"/>${index % Math.max(1, Math.ceil(report.trend.length / 7)) === 0 ? `<text x="${x}" y="180">${esc(row.label)}</text>` : ''}</g>`; }).join('')}</svg>`;
    const metricCards = `<div class="off-metrics">${metric('created', '本期订单总量', m.created, '按下单时间', 'blue')}${metric('paid', '本期付款成功', m.paid, '按付款时间')}${metric('redeemed', '本期核销完成', m.redeemed, '按核销时间', 'green')}${metric('pending', '截至期末未核销', m.pending, '含前期未核销订单', 'amber')}${metric('refunded', '本期退款完成', m.refunded, '按退款完成时间')}<button class="off-metric" data-off-basis="gifted" data-off-metric="gifted"><span>本期赠送消费券 ↗</span><strong>${esc(m.reward.quantity)}</strong><p>${m.reward.orders}笔实际入账</p><small>核销后进入会员现有消费券账户</small></button></div>`;
    const groupRows = report.groups.map(row => `<tr><td>${esc(row.label)}</td><td>${row.paid.orders} / ${row.paid.quantity}</td><td>${row.redeemed.orders} / ${row.redeemed.quantity}</td><td>${row.pending.orders} / ${row.pending.quantity}</td><td>${row.refunded.orders} / ${row.refunded.quantity}</td><td>${esc(row.reward.quantity)}</td><td><button class="button" data-off-filter-store="${esc(row.storeId)}">查看</button></td></tr>`).join('');
    const rows = report.details.slice((reportPage - 1) * 10, reportPage * 10), pages = Math.max(1, Math.ceil(report.details.length / 10));
    return `<div class="off-periods">${[['today', '今日'], ['week', '本周'], ['month', '本月'], ['quarter', '本季度']].map(([key, text]) => `<button class="button" data-off-period="${key}">${text}</button>`).join('')}<span>支持自定义日期 · 北京时间</span></div><form id="offline-report-form" class="off-filter">${label('开始日期', input('start', filters.start, 'type="date" required max="' + today() + '"'))}${label('结束日期', input('end', filters.end, 'type="date" required max="' + today() + '"'))}${label('门店', select('storeId', shopOptions(), filters.storeId, '全部门店'))}${label('商品', select('productId', productOptions(), filters.productId, '全部商品'))}${label('明细口径', select('basis', Object.entries(basisNames), filters.basis))}${label('订单号/门店/商品', input('q', filters.q))}<button class="button blue">查询</button></form><p class="off-caption">${esc(report.start)} — ${esc(report.end)} · 截至 ${esc(report.cutoff)} · ${esc(report.source)}</p><div class="notice amber">${esc(report.cashNotice)}</div>${metricCards}<div class="off-middle"><section class="panel off-panel"><h2>付款与核销趋势 <small>蓝色：付款 / 绿色：核销 · 笔</small></h2><div class="off-chart">${chart}</div><p>分别按事件时间，今天核销可来自以前付款的订单。</p></section><section class="panel off-panel"><h2>核销进度与待处理</h2><strong class="off-rate">${report.cohort.rate === null ? '—' : report.cohort.rate + '%'}</strong><p>本期付款 ${report.cohort.paid} 笔中，截至期末 ${report.cohort.redeemed} 笔已核销</p>${[['paid', '可核销'], ['refund_pending', '退款审核中'], ['refunding', '退款处理中'], ['expired', '已过期']].map(([key, text]) => `<button class="off-stock" data-off-pending="${key}">${text}<b>${report.statuses[key].orders}笔 / ${report.statuses[key].quantity}份</b></button>`).join('')}<p>可核销订单预计赠消费券 ${esc(report.anticipatedGift)}，尚未到账。</p></section></div><section class="panel off-panel"><h2>本期支付与退款组成</h2><div class="off-funds">${report.funds.map((row, index) => `<div><h3>${['现金实收（元）', '抵扣券使用数量', '消费券使用数量'][index]}</h3><strong>${index === 0 ? money(row.net) : voucher(row.net)}</strong><p>本期${index === 0 ? '实收' : '使用'} ${index === 0 ? money(row.paid) : voucher(row.paid)} · ${index === 0 ? '已退' : '退回'} ${index === 0 ? money(row.refunded) : voucher(row.refunded)}</p></div>`).join('')}</div><p>净额可以包含以前订单退款；券数量单独统计，不计作现金收入。</p></section><section class="panel off-panel"><div class="off-section"><h2>经营汇总 <small>笔 / 份</small></h2><div><button class="button" data-off-group="store">按门店</button><button class="button" data-off-group="product">按商品</button></div></div>${table([filters.groupBy === 'product' ? '商品' : '门店', '付款', '核销', '截至未核销', '退款', '已赠消费券', ''], groupRows || empty(7, '暂无经营记录'))}</section><section class="panel off-panel"><div class="off-section"><h2>${basisNames[filters.basis]} <small>${report.details.length}笔 / ${report.details.reduce((sum, row) => sum + row.quantity, 0)}份</small></h2><button class="button" data-off-export>导出当前明细 CSV</button></div>${filters.status ? `<p>当前状态：${statusNames[filters.status]} <button class="button" data-off-clear-status>清除</button></p>` : ''}${table(['订单 / 商品', '份数', '截至状态', '付款时间', '核销 / 方式', '实际赠券', '付款来源', ''], rows.map(row => `<tr><td>${esc(row.id)}<small>${esc(row.productName)} · ${esc(row.storeName)}</small></td><td>${row.quantity}</td><td>${esc(row.stateName)}</td><td>${esc(row.paidAt || '—')}</td><td>${esc(row.redeemedAt || '—')}<small>${esc(row.redeemedBy || '')}</small></td><td>${esc(row.gift)}</td><td>${esc(row.paymentSource)}</td><td><button class="button" data-off-order="${row.id}">查看订单</button></td></tr>`).join('') || empty(8, '暂无匹配记录'))}<div class="off-pagination"><span>每页10笔 · 第${reportPage}/${pages}页</span><button class="button" data-off-report-page="${reportPage - 1}" ${reportPage === 1 ? 'disabled' : ''}>上一页</button><button class="button" data-off-report-page="${reportPage + 1}" ${reportPage === pages ? 'disabled' : ''}>下一页</button></div></section><p class="off-caption">1单买3份，记1笔订单/3份商品；整单核销记1笔核销/3份已核销。未核销是截至时点存量，不能直接用本期付款数减本期核销数。</p>`;
  }
  function orders() {
    return `<section class="panel off-panel"><h2>订单与整单核销</h2><p>平台人工核销、店员扫码共用订单状态；核销后赠券计入该会员现有消费券账户及账单。点击订单查看付款、有效期和操作记录。</p>${table(['订单 / 会员', '门店 / 商品', '份数', '状态', '付款组成', '赠消费券', ''], workspace.orders.map(row => `<tr><td>${esc(row.id)}<small>${esc(memberName(row.memberId))}</small></td><td>${esc(row.storeName)}<small>${esc(row.productName)}</small></td><td>${row.quantity}</td><td>${esc(row.stateName)}</td><td>现金 ${esc(row.cash)}<small>${row.electronicUnits > 0 ? '历史抵扣券 ' + esc(row.electronic) + ' / ' : ''}消费券 ${esc(row.consumption)}</small><small>${esc(row.paymentLabel)}</small></td><td>${esc(row.rewardTotal)}<small>${row.rewardIssued ? '已到账' : row.state === 'refunded' ? '未赠送' : '核销后到账'}</small></td><td><button class="button blue" data-off-order="${row.id}">查看 / 处理</button></td></tr>`).join('') || empty(7, '暂无门店订单，小程序下单后显示'))}</section>`;
  }
  function products() {
    return `<section class="panel off-panel"><div class="off-section"><h2>门店商品与套餐</h2><button class="button blue" data-off-edit-product="new">新增商品</button></div>${table(['商品 / 门店', '售价', '可售库存', '付款比例', '每份赠消费券', '有效期', '状态', ''], workspace.products.map(row => `<tr><td>${esc(row.name)}<small>${esc(storeName(row.storeId))}</small></td><td>¥${esc(row.price)}</td><td>${row.stock}</td><td>现金 ${row.cashPercent}%<small>消费券 ${row.consumptionPercent}%</small></td><td>${esc(row.reward)}</td><td>${esc(row.validityText)}</td><td>${row.status === 'normal' ? '已上架' : '已下架'}</td><td><button class="button" data-off-edit-product="${row.id}">编辑</button></td></tr>`).join('') || empty(8, '请先新增门店，再设置商品；不自动植入示例商品'))}</section>`;
  }
  function stores() {
    return `<section class="panel off-panel"><div class="off-section"><h2>门店资料</h2><button class="button blue" data-off-edit-store="new">新增门店</button></div>${table(['门店', '城市 / 地址', '电话', '状态', ''], workspace.stores.map(row => `<tr><td>${esc(row.name)}</td><td>${esc(row.city)}<small>${esc(row.address)}</small><small>${row.latitude === null || row.latitude === undefined ? '地图位置待完善' : '已设置地图位置'}</small></td><td>${esc(row.phone || '未设置')}</td><td>${row.status === 'normal' ? '营业中' : '已停用'}</td><td><button class="button" data-off-edit-store="${row.id}">编辑</button></td></tr>`).join('') || empty(5, '暂无门店，新增后可在小程序查看'))}</section>`;
  }
  function staff() {
    return `<section class="panel off-panel"><h2>店员核销授权</h2><p>店员使用自己的会员身份，只能扫描已授权门店的核销码。撤销授权即时生效。</p><form id="offline-staff-form" class="off-filter">${label('选择会员', select('memberId', workspace.members.map(row => [row.id, row.name + ' / ' + row.memberId]), '', '请选择会员'))}${label('所属门店', select('storeId', shopOptions(), '', '请选择门店'))}<button class="button blue">添加 / 恢复授权</button></form>${table(['店员会员', '所属门店', '状态', ''], workspace.staff.map(row => `<tr><td>${esc(memberName(row.memberId))}</td><td>${esc(storeName(row.storeId))}</td><td>${row.status === 'normal' ? '已授权' : '已停用'}</td><td><button class="button" data-off-staff-toggle="${row.id}">${row.status === 'normal' ? '撤销授权' : '恢复授权'}</button></td></tr>`).join('') || empty(4, '暂无授权店员'))}</section>`;
  }
  function modal(title, body) {
    document.querySelector('#offline-modal')?.remove();
    const dialog = document.createElement('dialog'); dialog.id = 'offline-modal'; dialog.className = 'off-modal'; dialog.innerHTML = `<div class="off-section"><h2>${title}</h2><button type="button" class="button" data-off-close aria-label="关闭">×</button></div>${body}<p class="error" id="offline-modal-error" role="alert"></p>`; document.body.append(dialog); dialog.showModal();
  }
  function detailImagesHTML() {
    return (editing.detailImages || []).map((url,index,rows)=>`<div class="off-detail-image"><img src="${esc(url)}" alt="详情图${index+1}"><span>第${index+1}张</span><div><button type="button" class="button" data-off-detail-action="up" data-index="${index}" ${index===0?'disabled':''}>上移</button><button type="button" class="button" data-off-detail-action="down" data-index="${index}" ${index===rows.length-1?'disabled':''}>下移</button><button type="button" class="button" data-off-detail-action="remove" data-index="${index}">删除</button></div></div>`).join('');
  }
  function detailImagePicker() {
    return `<div class="off-detail-editor"><strong>详情图片（可多选）</strong><input type="file" multiple accept="image/png,image/jpeg,image/webp" data-off-detail-upload><p>最多20张，单张8MB以内；支持PNG、JPEG、WebP。按顺序展示，可上移、下移或删除；保存商品后生效。</p><div class="off-detail-images" data-off-detail-list>${detailImagesHTML()}</div></div>`;
  }
  async function uploadImage(file) {
    if (file.size > 8 * 1024 * 1024 || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw Error('请选择8MB以内的PNG、JPEG或WebP图片');
    const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(Error('图片读取失败'));reader.readAsDataURL(file);});
    return api('upload','POST',{base64},'admin');
  }
  function refreshReward(form) {
    if (!form) return;
    const cash = Number(form.elements.offline_cashPercent.value), reward = form.elements.reward;
    const limit = (Math.round(Number(form.elements.price.value || 0) * 100) * 79 / 10000).toFixed(4);
    reward.disabled = cash < 100; reward.max = limit;
    if (reward.disabled) reward.value = '0';
    form.querySelector('[data-off-reward-hint]').textContent = reward.disabled ? '支持消费券抵扣的商品，核销后不再赠送消费券；赠券固定为0。' : '每份赠券上限 ' + limit + '（售价的79%）；0表示不赠，整单核销成功后一次到账。';
  }
  function editProduct(id) {
    editing = workspace.products.find(row => row.id === id) || { name: '', description: '', image: '', price: '', stock: 0, cashPercent: 100, consumptionPercent: 0, reward: '0', validity: 'unlimited', validDays: 30, status: 'normal', storeId: workspace.stores[0]?.id || '' };
    if (!workspace.stores.length) { toast('请先新增门店'); return; }
    editing={...editing,consumptionPercent:100-Number(editing.cashPercent),detailImages:[...(editing.detailImages||[])]};
    modal(editing.id ? '编辑门店商品' : '新增门店商品', `<form id="offline-product-form" class="off-form">${label('所属门店', select('storeId', shopOptions(), editing.storeId))}${label('商品 / 套餐名称', input('name', editing.name, 'required maxlength="100"'))}${label('售价（元 / 份）', input('price', editing.price, 'type="number" required min="0.01" step="0.01" max="1000000"'))}${label('可售库存（不含已下单预留数量）', input('stock', editing.stock, 'type="number" required min="0" max="1000000" step="1"'))}<div class="off-ratios">${[['cashPercent', '现金比例'], ['consumptionPercent', '消费券比例']].map(([key, title]) => label(title + '（%）', input('offline_' + key, editing[key], `type="number" min="${key === 'cashPercent' ? 50 : 0}" max="${key === 'cashPercent' ? 100 : 50}" step="1" required data-off-ratio`))).join('')}</div><p>现金至少50%，消费券最多50%；两项自动互补为100%。消费券不足的部分由现金补足。</p>${label('每份赠送消费券（数量）', input('reward', editing.reward, 'type="number" min="0" step="0.0001" required'))}<p data-off-reward-hint>仅全额现金商品可赠券，上限为售价79%；整单核销成功后一次到账。</p>${label('有效期', select('validity', [['unlimited', '不限期'], ['days', '付款成功后N天']], editing.validity))}<div data-off-days ${editing.validity === 'days' ? '' : 'hidden'}>${label('有效天数（有限期填写）', input('validDays', editing.validDays || 30, 'type="number" min="1" max="3650" step="1"' + (editing.validity === 'days' ? '' : ' disabled')))}<p>有限期按付款成功时间加N×24小时计算，订单显示实际截止时间。</p></div>${imagePicker(editing.image)}${detailImagePicker()}${label('商品说明', `<textarea name="description" maxlength="2000">${esc(editing.description)}</textarea>`)}${label('上架状态', select('status', [['normal', '已上架'], ['hidden', '已下架']], editing.status))}<button class="button blue">保存商品设置</button></form>`);
    refreshReward(document.querySelector('#offline-product-form'));
  }
  function editStore(id) {
    editing = workspace.stores.find(row => row.id === id) || { name: '', city: '', address: '', phone: '', image: '', status: 'normal' };
    modal(editing.id ? '编辑门店' : '新增门店', `<form id="offline-store-form" class="off-form">${[['name', '门店名称'], ['city', '城市'], ['address', '详细地址'], ['phone', '联系电话']].map(([key, title]) => label(title, input(key, editing[key], key === 'name' ? 'required maxlength="100"' : ''))).join('')}${label('地图纬度', input('latitude', editing.latitude ?? '', 'type="number" min="-90" max="90" step="0.000001" placeholder="例：31.230416"'))}${label('地图经度', input('longitude', editing.longitude ?? '', 'type="number" min="-180" max="180" step="0.000001" placeholder="例：121.473701"'))}<p><a href="https://lbs.qq.com/getPoint/" target="_blank" rel="noopener noreferrer">打开腾讯地图坐标拾取器 ↗</a>，搜索门店地址并点选实际位置，将经度和纬度填入对应栏。使用GCJ-02坐标。可暂留空；填写后参与最近门店推荐和导航。</p>${label('店主会员', select('ownerMemberId', workspace.members.map(m => [m.id, m.name + ' / ' + m.memberId]), editing.ownerMemberId || '', '暂不绑定'))}${label('平台服务费率（%）', input('serviceFeePercent', editing.serviceFeePercent ?? '', 'type="number" min="0" max="100" step="0.01" placeholder="未填写不启用该店结算"'))}<p>历史抵扣券不计结算；新单仅使用现金和消费券。总服务费从消费券结算款扣，不足结转待补。</p>${label('门店分类', select('category', [['', '未分类'], ['海鲜餐饮', '海鲜餐饮'], ['礼盒自提', '礼盒自提']], editing.category || ''))}${imagePicker(editing.image)}${label('营业状态', select('status', [['normal', '营业中'], ['hidden', '已停用']], editing.status))}<button class="button blue">保存门店</button></form>`);
  }
  function showOrder(id) {
    actionOrder = workspace.orders.find(row => row.id === id); if (!actionOrder) { toast('订单已更新，请刷新后查看'); return; }
    const row = actionOrder;
    modal('门店订单详情', `<div class="off-order-detail"><strong>${esc(row.id)}</strong><p>${esc(memberName(row.memberId))}</p><h3>${esc(row.productName)} × ${row.quantity}份</h3><p>${esc(row.storeName)} · ${esc(row.stateName)} · ${esc(row.validityText)}</p><p>商品合计 ¥${esc(row.total)}；现金 ${esc(row.cash)}${row.electronicUnits > 0 ? '、历史抵扣券 ' + esc(row.electronic) : ''}、消费券 ${esc(row.consumption)}</p><p>${esc(row.paymentLabel || '尚未付款')}</p><p>赠消费券 ${esc(row.rewardTotal)}：${row.rewardIssued ? '已计入会员消费券账户' : '整单核销成功后到账'}</p>${row.refundReason ? `<p>退款申请：${esc(row.refundReason)}</p>` : ''}${row.review ? `<p>审核说明：${esc(row.review.reason)}</p>` : ''}${row.state === 'refunding' ? `<div class="notice amber">已向微信发起原路退款 ¥${esc(row.cash)}，等待退款结果；券与库存在退款成功后返还。${row.wechatRefund?.error ? '最近一次报错：' + esc(row.wechatRefund.error) : ''}</div>` : ''}<div class="off-order-actions">${row.state === 'unpaid' && workspace.localRecordingAvailable ? '<button class="button amber" data-off-order-action="record-payment">本地调试收款记账</button>' : ''}${row.canRedeem ? '<button class="button blue" data-off-order-action="redeem">整单一次核销</button>' : ''}${row.state === 'refund_pending' ? '<button class="button blue" data-off-order-action="approve">审核通过</button><button class="button" data-off-order-action="reject">驳回退款</button>' : ''}${row.state === 'refunding' ? '<button class="button blue" data-off-order-action="refund-sync">查询退款结果</button>' : ''}${['paid', 'refund_pending', 'refunding'].includes(row.state) && row.paymentReceipt?.source === 'wechat-pay' ? '<button class="button amber" data-off-order-action="refund-external">登记商户平台已退款</button>' : ''}<a class="button" href="#currencyXfq">查看后台消费券账单</a></div><h3>操作记录</h3>${row.events.map(event => `<p>${esc(new Date(event.at).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }))} · ${esc({ created: '下单', paid: '付款', redeemed: '整单核销', reward_issued: '赠券入账', refund_requested: '申请退款', refund_rejected: '退款驳回', wechat_refund_started: '发起原路退款', wechat_refund_released: '原路退款未完成退回待审核', refunded: '退款完成', cancelled: '取消订单' }[event.type] || event.type)}</p>`).join('')}</div>`);
  }
  function confirmAction(action) {
    const row = actionOrder;
    const title = { 'record-payment': '本地调试收款记账', redeem: '确认整单核销', approve: '审核通过并处理退款', reject: '驳回退款', 'refund-sync': '查询退款结果', 'refund-external': '登记微信商户平台已退款' }[action];
    modal(title, `<form id="offline-order-action-form" class="off-form" data-action="${action}"><p>${esc(row.productName)} × <strong>${row.quantity}份</strong> · ${esc(row.storeName)}</p>${action === 'redeem' ? `<p>确认后一次核销全部${row.quantity}份；赠消费券 ${esc(row.rewardTotal)}进入该会员现有消费券账户，不能按份拆分。</p><label class="off-checkbox"><input type="checkbox" name="wholeOrder" required>已核对本单全部商品和总数量</label>` : action === 'refund-sync' ? `<p>向微信查询商户退款单号 <strong>${esc(row.wechatRefund?.outRefundNo || '')}</strong> 的最新结果；退款成功后立即返还券与库存。查询不产生资金动作，可重复执行。</p>` : action === 'refund-external' ? `<div class="notice amber">仅在已经通过微信商户平台手工退款后使用：登记后回补券与库存、冲回结算，<strong>不可撤销</strong>，也不会再向微信发起退款。请勿对本系统已发起退款的单重复登记。</div>${label('退款单号', '<input name="externalRefundId" required maxlength="64" placeholder="微信商户平台的退款单号">')}${label('登记说明', '<textarea name="reason" required maxlength="300"></textarea>')}<label class="off-checkbox"><input type="checkbox" name="confirmExternalRefund" required>我确认这笔款已在微信商户平台退回给用户</label>` : label('处理说明', '<textarea name="reason" required maxlength="300"></textarea>')}${action === 'approve' && row.cashCents > 0 && row.paymentReceipt?.source === 'wechat-pay' ? `<div class="notice">本单现金是渠道实收，审核通过后将通过原路退回 ¥${esc(row.cash)}，退还到用户微信零钱或原支付方式；券与库存在退款成功后返还，不需要勾选本地冲销。</div>` : action === 'record-payment' || action === 'approve' && row.cashCents > 0 ? `<div class="notice amber">${action === 'record-payment' ? '仅记录本机调试现金金额，不调用在线支付，也不表示已经收到现金。' : '原订单是本地调试收款记账，本次只冲销本地记录，返还实际使用的券，不表示真实现金退款。'}</div><label class="off-checkbox"><input type="checkbox" name="confirmLocalRecording" required>我确认这是本地调试记账${action === 'approve' ? '冲销' : ''}</label>` : ''}<button class="button blue">确认${title}</button></form>`);
  }
  function csvExport() {
    const keys = ['id', 'memberId', 'storeName', 'productName', 'quantity', 'stateName', 'createdAt', 'paidAt', 'redeemedAt', 'redeemedBy', 'refundedAt', 'cash', 'electronic', 'consumption', 'refundCash', 'refundElectronic', 'refundConsumption', 'gift', 'paymentSource'];
    const names = ['订单号', '会员记录ID', '门店', '商品', '份数', '截至状态', '下单时间', '付款时间', '核销时间', '核销方式', '退款时间', '现金调试记账元', '抵扣券使用数量', '消费券使用数量', '现金调试冲销元', '抵扣券退回数量', '消费券退回数量', '赠消费券到账数量', '付款来源'];
    const cell = value => { let s = String(value ?? ''); if (/^[\s]*[=+@\-]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; return '"' + s.replaceAll('"', '""') + '"'; };
    const content = '\ufeff' + [names, ...report.details.map(row => keys.map(key => row[key]))].map(row => row.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' })), link = document.createElement('a'); link.href = url; link.download = `门店_${basisNames[filters.basis]}_${report.start}_${report.end}.csv`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function render() {
    workspace = await api('offline/workspace');
    if (tab === 'reports') { report = await api('offline/report?' + new URLSearchParams(filters)); reportPage = Math.min(reportPage, Math.max(1, Math.ceil(report.details.length / 10))); }
    const content = tab === 'pickup' ? await pickup.render(workspace) : tab === 'finance' ? await finance.render(workspace) : { reports, orders, products, stores, staff }[tab]();
    return `<div class="offline-workspace">${header('线下门店经营', subtitle, '<button class="button" data-off-refresh>刷新</button>')}<div class="off-tabs">${[['reports', '经营报表'], ['orders', '订单与核销'], ['products', '商品设置'], ['stores', '门店资料'], ['finance', '商家结算与提现'], ['staff', '店员授权'], ['pickup', '商城自提核销']].map(([id, title]) => `<button class="${tab === id ? 'active' : ''}" data-off-tab="${id}">${title}</button>`).join('')}</div>${content}</div>`;
  }
  async function perform(fn) { if (running) return; running = true; const form = document.querySelector('#offline-modal form'); const button = form?.querySelector('button[type=submit],button:not([type])'); if (button) button.disabled = true; try { await fn(); } catch (error) { const target = document.querySelector('#offline-modal-error'); if (target) target.textContent = error.message; else toast(error.message); } finally { running = false; if (button) button.disabled = false; } }
  const close = () => document.querySelector('#offline-modal')?.close();
  window.addEventListener('hashchange', close);
  document.addEventListener('click', event => {
    const button = event.target.closest('button'); if (!button || button.disabled) return;
    if(button.dataset.offDetailAction) {
      if(running||button.form?.id!=='offline-product-form')return;
      const index=Number(button.dataset.index),images=editing.detailImages,action=button.dataset.offDetailAction;
      if(!Number.isInteger(index)||index<0||index>=images.length)return;
      if(action==='remove')images.splice(index,1);
      else {const target=index+(action==='up'?-1:1);if(target<0||target>=images.length)return;[images[index],images[target]]=[images[target],images[index]];}
      button.form.querySelector('[data-off-detail-list]').innerHTML=detailImagesHTML();return;
    }
    if (button.hasAttribute('data-off-close')) close();
    if (button.dataset.offEditProduct) editProduct(button.dataset.offEditProduct);
    if (button.dataset.offEditStore) editStore(button.dataset.offEditStore);
    if (button.dataset.offOrder) showOrder(button.dataset.offOrder);
    if (button.dataset.offOrderAction) confirmAction(button.dataset.offOrderAction);
    if (button.hasAttribute('data-off-export')) csvExport();
    if (button.dataset.offTab) { close(); tab = button.dataset.offTab; refresh(); }
    if (button.hasAttribute('data-off-refresh')) refresh();
    if (button.dataset.offBasis) { filters.basis = button.dataset.offBasis; filters.status = ''; reportPage = 1; refresh(); }
    if (button.dataset.offGroup) { filters.groupBy = button.dataset.offGroup; refresh(); }
    if (button.dataset.offPending) { Object.assign(filters, { basis: 'pending', status: button.dataset.offPending }); reportPage = 1; refresh(); }
    if (button.hasAttribute('data-off-clear-status')) { filters.status = ''; refresh(); }
    if (button.dataset.offFilterStore) { Object.assign(filters, { storeId: button.dataset.offFilterStore, productId: '', q: '' }); reportPage = 1; refresh(); }
    if (button.dataset.offReportPage) { reportPage = Number(button.dataset.offReportPage); refresh(); }
    if (button.dataset.offPeriod) {
      const end = today(), startDate = new Date(end + 'T00:00:00+08:00'), key = button.dataset.offPeriod;
      if (key === 'week') startDate.setTime(startDate.getTime() - ((startDate.getUTCDay() + 7) % 7) * 86400000);
      const month = Number(end.slice(5, 7));
      Object.assign(filters, { start: key === 'today' ? end : key === 'week' ? date(startDate) : `${end.slice(0, 4)}-${String(key === 'quarter' ? Math.floor((month - 1) / 3) * 3 + 1 : month).padStart(2, '0')}-01`, end, status: '' }); reportPage = 1; refresh();
    }
    if (button.dataset.offStaffToggle) perform(async () => { const row = workspace.staff.find(row => row.id === button.dataset.offStaffToggle); await api('offline/staff', 'POST', { ...row, status: row.status === 'normal' ? 'hidden' : 'normal' }); toast('店员授权已更新'); await refresh(); });
  });
  document.addEventListener('input', event => {
    const form = event.target.form;
    if (form?.id !== 'offline-product-form') return;
    if (event.target.hasAttribute('data-off-ratio') && event.target.value !== '' && event.target.validity.valid) {
      const cash = form.elements.offline_cashPercent, consumption = form.elements.offline_consumptionPercent;
      (event.target === cash ? consumption : cash).value = 100 - Number(event.target.value);
    }
    refreshReward(form);
  });
  document.addEventListener('change', event => {
    if(event.target.hasAttribute('data-off-detail-upload')) {
      const chooser=event.target,files=[...chooser.files],form=chooser.form,draft=editing;
      if(running||!files.length){chooser.value='';return;}
      perform(async()=>{
        try {
          if(files.length+draft.detailImages.length>20)throw Error('详情图片最多20张');
          for(const file of files)if(file.size>8*1024*1024||!['image/png','image/jpeg','image/webp'].includes(file.type))throw Error('请选择8MB以内的PNG、JPEG或WebP图片');
          const uploaded=[];for(const file of files)uploaded.push((await uploadImage(file)).url);
          if(editing!==draft||!form.isConnected)return;
          draft.detailImages=[...new Set([...draft.detailImages,...uploaded])];
          form.querySelector('[data-off-detail-list]').innerHTML=detailImagesHTML();
        } finally {chooser.value='';}
      });return;
    }
    if (event.target.hasAttribute('data-off-upload')) {
      const file = event.target.files[0], form = event.target.form; if (!file) return;
      perform(async () => {
        if (file.size > 8 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw Error('请选择8MB以内的PNG、JPEG或WebP图片');
        const encoded = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(Error('图片读取失败')); reader.readAsDataURL(file); });
        const result = await api('upload', 'POST', { base64: encoded }, 'admin'); form.elements.image.value = result.url; form.querySelector('[data-off-image-preview]').src = result.url;
      });
    }
    if (event.target.form?.id === 'offline-product-form' && event.target.name === 'validity') { event.target.form.querySelector('[data-off-days]').hidden = event.target.value !== 'days'; event.target.form.elements.validDays.disabled = event.target.value !== 'days'; }
    if (event.target.form?.id === 'offline-report-form' && event.target.name === 'storeId') { const value = event.target.value, target = event.target.form.elements.productId; target.innerHTML = '<option value="">全部商品</option>' + workspace.products.filter(row => !value || row.storeId === value).map(row => `<option value="${esc(row.id)}">${esc(row.name)}</option>`).join(''); }
  });
  document.addEventListener('submit', event => {
    const form = event.target;
    if (!['offline-product-form', 'offline-store-form', 'offline-staff-form', 'offline-order-action-form', 'offline-report-form'].includes(form.id)) return;
    event.preventDefault(); perform(async () => {
      const data = Object.fromEntries(new FormData(form));
      if(form.id==='offline-product-form')data.detailImages=[...(editing.detailImages||[])];
      if (form.id === 'offline-product-form') for (const key of ['cashPercent', 'consumptionPercent']) { data[key] = data['offline_' + key]; delete data['offline_' + key]; }
      if (form.id === 'offline-report-form') { const previous = { ...filters }; Object.assign(filters, data, { status: '' }); try { await api('offline/report?' + new URLSearchParams(filters)); } catch (error) { Object.assign(filters, previous); throw error; } reportPage = 1; await refresh(); return; }
      if (form.id === 'offline-staff-form') { const old = workspace.staff.find(row => row.memberId === data.memberId && row.storeId === data.storeId); await api('offline/staff', 'POST', { ...data, status: 'normal', version: old?.version || 0 }); }
      else if (form.id === 'offline-order-action-form') { const action = form.dataset.action; await api('offline/orders/' + actionOrder.id + '/' + (['approve', 'reject'].includes(action) ? 'refund-review' : action), 'POST', { ...data, version: actionOrder.version, wholeOrder: data.wholeOrder === 'on', confirmLocalRecording: data.confirmLocalRecording === 'on', confirmExternalRefund: data.confirmExternalRefund === 'on', ...(['approve', 'reject'].includes(action) ? { decision: action } : {}) }); }
      else { const section = form.id === 'offline-product-form' ? 'products' : 'stores'; await api('offline/' + section + (editing.id ? '/' + editing.id : ''), editing.id ? 'PUT' : 'POST', { ...data, version: editing.version }); }
      close(); toast('已保存，会员账户和订单状态以后台实际记录为准'); await refresh();
    });
  });
  return { render };
}
