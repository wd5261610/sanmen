/**
 * 易货专区（平台端 v3）
 *
 * 页面职责：商家入驻（录入即开通） → 商品核价 → 分成台账。
 * 交易侧（下单、付款、收货、退款）走既有订单模块，这里只看结果账。
 *
 * 现行规则（2026-11-29 修订）：**不签协议、不缴保证金、不设券销售额度**，
 *   录入商户即开通经营；易货区 100% 抵扣券；
 *   成交后商家得 90%、买家推荐人得 5%、平台得 5%（均为不可提现的抵扣券）。
 *   推荐人 = 下单会员本人的邀请人，商户不再绑定招商人。
 *   核价改为**线下议定**：系统不再校验零售价倍数，只在后台登记核定价后上架。
 *   平台自营仓（商户 selfWarehouse）的 90% 不进负责人会员账户，记 role='platform_self'，
 *   与 5% 的平台分成分科目留台账。
 *
 * 2026-11-29 起删除保证金与券额度两条规则：押金台账、额度校验、额度耗尽自动下架、
 * 退出退押金、押金扣抵核销全部移除，商户能卖多少只取决于库存。
 */
export function createBarterPage({ api, esc, toast, refresh }) {
  let overview = null;
  let saving = false;
  let busyId = '';
  // 账本视图：非空时整页只渲染这家商户的账本，返回按钮清空后回到列表
  let accountId = '';

  const money = value => '¥' + Number(value || 0).toFixed(2);
  const stamp = iso => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '—');
  const bps = value => (Number(value || 0) / 100).toFixed(2) + '%';
  const statusBadge = (status, labels) => {
    const tone = { active: 'normal', applying: 'amber', pending_deposit: 'amber', quota_exhausted: 'amber', suspended: 'muted', exited: 'muted' }[status] || 'muted';
    return `<span class="badge ${tone}">${esc(labels?.[status] || status)}</span>`;
  };
  const rowEmpty = (colspan, text) => `<tr><td colspan="${colspan}" class="muted">${esc(text)}</td></tr>`;

  /* ------------------------------- 规则 ------------------------------- */

  function ruleCard(rule, stats) {
    const state = rule.enabled ? '<span class="badge normal">已启用</span>' : '<span class="badge">已暂停</span>';
    return `<section class="panel">
      <div class="panel-header">当前规则 ${state}<small>改动只影响之后发生的交易</small></div>
      <div class="detail-grid" style="padding:0 18px 6px">
        <div class="detail-field"><label>服务费率</label><div>${bps(rule.serviceFeeBps)}<small>${Number(rule.serviceFeeBps) > 0 ? '按销售额计提，仅记账' : '已停用，平台改从每笔抽 5%'}</small></div></div>
        <div class="detail-field"><label>商家分成</label><div>${bps(rule.merchantBps)}</div></div>
        <div class="detail-field"><label>推荐人分成</label><div>${bps(rule.referrerBps)}<small>给买家本人的邀请人</small></div></div>
        <div class="detail-field"><label>平台分成</label><div>${bps(rule.platformBps)}<small>买家无邀请人时，这份也归平台</small></div></div>
        <div class="detail-field"><label>上架算力费</label><div>${bps(rule.accelFeeBps)}<small>除总仓外，按成交额从商家算力积分划给平台</small></div></div>
        <div class="detail-field"><label>核价方式</label><div>线下核价<small>系统不校验零售价倍数，后台登记核定价后上架</small></div></div>
        <div class="detail-field"><label>商户 / 经营中</label><div>${stats.merchantCount} 家 / ${stats.activeCount} 家</div></div>
        <div class="detail-field"><label>累计销售额</label><div>${money(stats.soldYuan)}</div></div>
        <div class="detail-field"><label>已发放分成券</label><div>${money(stats.issuedYuan)}<small>已冲回 ${money(stats.reversedYuan)}</small></div></div>
        <div class="detail-field"><label>追缴挂账</label><div>${Number(stats.debtYuan) > 0 ? money(stats.debtYuan) : '无'}<small>追不回的券，挂账待线下追缴</small></div></div>
        <div class="detail-field"><label>平台自营货款</label><div>${money(stats.platformSelfYuan)}<small>自营仓的 90%，不进负责人会员账户</small></div></div>
        <div class="detail-field"><label>累计上架算力费</label><div>${money(stats.accelFeeYuan)}<small>从商家算力积分划入平台，余额不足时该单不成立</small></div></div>
      </div>
      <div class="notice" style="margin:0 18px 16px">
        每笔成交按「商家 90% / 买家推荐人 5% / 平台 5%」拆分，三方相加恒等于订单额。
        推荐人取<strong>下单会员本人的邀请人</strong>（members.inviterId），买家没有邀请人时那份归平台。
        平台所得只记收入台账，不进任何会员账户；易货区 <code>cashCents = 0</code>，不支持现金。
        <br><strong>平台自营仓</strong>（在商户列表标记）的商品，商家那 90% 也不进负责人会员账户，
        与 5% 平台分成<strong>分科目</strong>记入台账（平台自营货款 / 平台分成），券留在总账号（渔洲易选），不进入任何会员的可花余额。
        <br><strong>上架算力费</strong>：除总仓外的商家，每成交一笔再按成交额的固定比例从<strong>本人算力积分</strong>划给平台
        （100 元券 → 10 算力积分）。商家余额不够这一笔时<strong>订单直接不成立</strong>（下单、付款、结算三道都拦），
        不欠账；扣分同时缩释放计划，保证释放完恰好为 0，不会放成负数；订单退款时该笔费用连同释放计划一起退回。
      </div>
    </section>`;
  }

  function ruleForm(rule) {
    return `<section class="panel">
      <div class="panel-header">调整规则</div>
      <form id="barter-rule-form" class="filters">
        <label>状态<select name="enabled"><option value="1" ${rule.enabled ? 'selected' : ''}>启用</option><option value="0" ${rule.enabled ? '' : 'selected'}>暂停</option></select></label>
        <label>服务费率（%）<input name="serviceFeePercent" value="${esc(String(Number(rule.serviceFeeBps) / 100))}" inputmode="decimal" required style="width:80px"></label>
        <label>商家分成（%）<input name="merchantPercent" value="${esc(String(Number(rule.merchantBps) / 100))}" inputmode="decimal" required style="width:80px"></label>
        <label>推荐人分成（%）<input name="referrerPercent" value="${esc(String(Number(rule.referrerBps) / 100))}" inputmode="decimal" required style="width:80px"></label>
        <label>平台分成（%）<input name="platformPercent" value="${esc(String(Number(rule.platformBps) / 100))}" inputmode="decimal" required style="width:80px"></label>
        <label>上架算力费（%）<input name="accelFeePercent" value="${esc(String(Number(rule.accelFeeBps || 0) / 100))}" inputmode="decimal" required style="width:80px"></label>
        <button class="button blue" ${saving ? 'disabled' : ''}>保存规则</button>
      </form>
    </section>`;
  }

  /* ------------------------------ 商家入驻 ----------------------------- */

  function merchantFormCard() {
    return `<section class="panel">
      <div class="panel-header">录入入驻申请<small>提交即开通经营，无任何前置缴费或额度；负责人必须是已在册会员</small></div>
      <form id="barter-merchant-form" class="filters">
        <label>商家名称<input name="name" required style="width:180px"></label>
        <label>执照号 / 信用代码<input name="license" required style="width:180px"></label>
        <label>联系人<input name="contact" required style="width:110px"></label>
        <label>联系电话<input name="phone" required style="width:130px"></label>
        <label>负责人会员 ID<input name="memberId" placeholder="会员记录 ID" required style="width:150px"></label>
        <label style="flex:1 1 260px">地址<input name="address" style="width:100%"></label>
        <label style="display:flex;align-items:center;gap:6px">平台自营仓<input type="checkbox" name="selfWarehouse" value="1" style="width:auto"></label>
        <button class="button blue" ${saving ? 'disabled' : ''}>提交申请</button>
      </form>
    </section>`;
  }

  function merchantsCard(merchants, labels) {
    const rows = merchants.map(row => `<tr>
      <td>
        <span class="row-name">${esc(row.name)}</span>${row.selfWarehouse ? ' <span class="badge normal">自营仓</span>' : ''}
        <small>${esc(row.license)} · ${esc(row.contact)} ${esc(row.phone)}</small>
      </td>
      <td><span class="row-name">${esc(row.memberName || row.memberId)}</span><small>负责人会员 ${esc(row.memberId)}</small></td>
      <td>${statusBadge(row.status, labels)}<small>${row.agreement ? '协议 ' + esc(row.agreement.signedNo) : '免签协议'}</small></td>
      <td>${row.productCount} 件</td>
      <td>
        <button class="button blue" data-barter-account="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>账本</button>
        <button class="button" data-barter-warehouse="${esc(row.id)}" data-barter-warehouse-on="${row.selfWarehouse ? '0' : '1'}" ${busyId === row.id ? 'disabled' : ''}>${row.selfWarehouse ? '取消自营仓' : '标记自营仓'}</button>
        ${row.status === 'active' ? `<button class="button" data-barter-suspend="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>暂停</button>` : ''}
        ${row.status === 'suspended' ? `<button class="button blue" data-barter-resume="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>恢复</button>` : ''}
        ${row.status !== 'exited' ? `<button class="button" data-barter-exit="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>退出清算</button>` : ''}
      </td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">易货商户 <small>${merchants.length} 家</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>商家</th><th>负责人</th><th>状态</th><th>商品</th><th>操作</th></tr></thead>
          <tbody>${rows || rowEmpty(5, '还没有易货商户。')}</tbody>
        </table>
      </div>
    </section>`;
  }

  /* ------------------------------ 商品核价 ----------------------------- */

  function reviewCard(products) {
    const rows = products.map(row => `<tr>
      <td><span class="row-name">${esc(row.name)}</span><small>${esc(row.merchantName)}</small></td>
      <td class="money">${money(row.proposedPriceYuan)}</td>
      <td class="money">${money(row.retailPriceYuan)}</td>
      <td><input data-barter-price="${esc(row.id)}" value="${esc(row.approvedPriceYuan)}" inputmode="decimal" style="width:100px"></td>
      <td>
        <button class="button blue" data-barter-approve="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>登记并上架</button>
        <button class="button" data-barter-reject="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>驳回</button>
      </td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">待登记核价商品 <small>${products.length} 件</small></div>
      <div class="notice" style="margin:0 18px 12px">
        <strong>线下核价</strong>：券标价由平台与商家线下议定，这里只登记结果，系统不校验零售价倍数（市场零售价仅作展示）。
        商家在后台「宝贝管理」新建商品时选择所属专区「易货专区」、填写归属商户与商家报价，商品会自动进入这里；登记后才可上架。
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>商品</th><th>商家报价</th><th>市场零售价（参考）</th><th>核定价（券）</th><th>操作</th></tr></thead>
          <tbody>${rows || rowEmpty(5, '没有待登记核价的商品。')}</tbody>
        </table>
      </div>
    </section>`;
  }

  function productsCard(products) {
    const rows = products.map(row => `<tr>
      <td><span class="row-name">${esc(row.name)}</span><small>${esc(row.merchantName)}</small></td>
      <td class="money">${money(row.approvedPriceYuan)}</td>
      <td class="money">${money(row.retailPriceYuan)}</td>
      <td>${row.stock}</td>
      <td>${statusBadge(row.status, { normal: '上架中', hidden: '已下架', pending: '待核价' })}</td>
      <td>${esc(stamp(row.approvedAt))}</td>
      <td>${row.status === 'normal'
        ? `<button class="button" data-barter-unpublish="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>下架</button>`
        : row.pendingReview
          ? `<button class="button" disabled title="登记核定价后才能上架">待登记核价，不可上架</button>`
          : `<button class="button blue" data-barter-publish="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>上架</button>`}</td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">易货商品 <small>${products.length} 件</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>商品</th><th>券标价</th><th>市场零售价</th><th>库存</th><th>状态</th><th>核价时间</th><th>操作</th></tr></thead>
          <tbody>${rows || rowEmpty(7, '还没有易货商品。')}</tbody>
        </table>
      </div>
    </section>`;
  }

  /* ------------------------------ 分成台账 ----------------------------- */

  function rewardsCard(rewards) {
    const rows = rewards.map(row => `<tr>
      <td><span class="row-name">${esc(row.memberName || row.memberId)}</span><small>${esc(row.role)} · ${bps(row.bps)}</small></td>
      <td><span class="row-name">${esc(row.merchantName)}</span><small>${esc(row.orderId)}</small></td>
      <td class="money">${money(row.amountYuan)}</td>
      <td class="money">${money(row.reversedYuan)}</td>
      <td class="money">${Number(row.debtYuan) > 0 ? money(row.debtYuan) : '—'}</td>
      <td>${esc(stamp(row.createdAt))}</td>
      <td>${Number(row.debtYuan) > 0 ? `<button class="button" data-barter-writeoff="${esc(row.id)}" ${busyId === row.id ? 'disabled' : ''}>标记已核销</button>` : esc(row.status)}</td>
    </tr>`).join('');
    return `<section class="panel">
      <div class="panel-header">分成流水 <small>最近 ${rewards.length} 条</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>收款会员</th><th>来源商家 / 订单</th><th>发放券</th><th>已冲回</th><th>待追缴</th><th>时间</th><th>状态</th></tr></thead>
          <tbody>${rows || rowEmpty(7, '还没有分成记录。')}</tbody>
        </table>
      </div>
    </section>`;
  }

  /* ------------------------------ 商户账本 ----------------------------- */

  /**
   * 总仓最关心的三件事：卖了多少货、到手多少券、券还剩多少在账上。
   * 这三个数分别来自两张表（orders / barterRewards）；保证金与券额度规则已取消，
   * 不再有「剩余可卖额度」这个概念。
   */
  function accountView(data) {
    const sales = data.sales;
    const voucher = data.voucher;
    const member = data.member;
    const stat = (label, value, hint) =>
      `<div class="detail-field"><label>${esc(label)}</label><div><span class="row-name">${esc(value)}</span>${hint ? `<small>${esc(hint)}</small>` : ''}</div></div>`;

    const productRows = data.products.map(row => `<tr>
      <td><span class="row-name">${esc(row.name)}</span><small>${esc(row.productId || '—')}</small></td>
      <td>${row.quantity}</td>
      <td class="money">${money(row.amountCents / 100)}</td>
      <td>${row.orderCount}</td>
    </tr>`).join('');

    const orderRows = data.orders.map(row => `<tr>
      <td><span class="row-name">${esc(row.id)}</span><small>${esc(stamp(row.at))}</small></td>
      <td>${row.settled ? '<span class="badge normal">已结算</span>' : row.refunded ? '<span class="badge muted">已退款</span>' : '<span class="badge amber">在途未结算</span>'}</td>
      <td>${row.quantity}</td>
      <td class="money">${money(row.amountYuan)}</td>
    </tr>`).join('');

    const entryRows = data.entries.map(row => `<tr>
      <td class="money">${money(row.moneyYuan)}</td>
      <td><span class="row-name">${esc(row.memo || row.type)}</span><small>${esc(row.type)}</small></td>
      <td class="money">${money(row.afterYuan)}</td>
      <td>${esc(stamp(row.postedAt))}</td>
    </tr>`).join('');

    // 上架算力费走的是算力积分，跟券不是一个余额 —— 单独一张表，避免「券没动、积分少了」看不懂
    const points = data.points || { balanceYuan: '0.00', accelFeeBps: 0, entries: [] };
    const pointsRows = (points.entries || []).map(row => `<tr>
      <td class="money">${money(row.moneyYuan)}</td>
      <td><span class="row-name">${esc(row.memo || row.type)}</span><small>${esc(row.type)}</small></td>
      <td class="money">${money(row.afterYuan)}</td>
      <td>${esc(stamp(row.postedAt))}</td>
    </tr>`).join('');

    return `<div class="heading">
      <div><h1>${esc(data.merchant.name)} · 总仓账本</h1><p>负责人 ${esc(member.name)}${member.memberId ? '（' + esc(member.memberId) + '）' : ''} · 数据截至 ${esc(stamp(data.generatedAt))}</p></div>
      <div class="heading-actions"><button class="button" data-barter-back>← 返回商户列表</button><button class="button" data-barter-refresh>刷新</button></div>
    </div>
    ${member.wechatBound ? '' : `<div class="notice error">⚠ 负责人会员没有绑定微信：分到名下的券登录不了小程序，看也看不到、花也花不掉，等于锁死在账上。请先把负责人换成已绑定微信的会员。</div>`}
    <section class="panel">
      <div class="panel-header">总览 <small>一眼看清卖了多少、收了多少、还剩多少</small></div>
      <div class="detail-grid" style="padding:0 18px 8px">
        ${stat('净销售额', money(sales.netYuan), `已结算 ${sales.orderCount} 单 · 客单价 ${money(sales.avgYuan)}`)}
        ${voucher.selfWarehouse
          ? stat('平台代收货款', money(voucher.netYuan), `自营仓 90% 不进会员账户 · 已发 ${money(voucher.issuedYuan)} · 冲回 ${money(voucher.reversedYuan)}`)
          : stat('累计入账券', money(voucher.netYuan), `已发 ${money(voucher.issuedYuan)} · 冲回 ${money(voucher.reversedYuan)}`)}
        ${voucher.selfWarehouse
          ? stat('负责人会员余额', money(voucher.balanceYuan), '与易货结算无关：自营仓成交不增加该余额')
          : stat('当前券余额', money(voucher.balanceYuan), voucher.externalVoucher ? '含非易货来源的券，故不计算已花掉金额' : `估算已花掉 ${money(voucher.spentYuan)}`)}
        ${stat('待结算', money(sales.pendingYuan), `${sales.pendingCount} 单在途，确认收货后才结算`)}
        ${stat('累计服务费', money(data.fee.accruedYuan), `按销售额 ${(Number(data.fee.serviceFeeBps) / 100).toFixed(2)}% 计提，仅记账`)}
        ${voucher.selfWarehouse
          ? stat('上架算力费', '总仓不收', '仅对总仓以外的商家按成交额收取')
          : stat('上架算力费', Number(data.fee.accelFeeBps) > 0 ? money(data.fee.accelChargedYuan) : '未启用',
            Number(data.fee.accelFeeBps) > 0 ? `按成交额 ${(Number(data.fee.accelFeeBps) / 100).toFixed(2)}% 从算力积分划给平台` : '平台未开启上架算力费')}
        ${stat('已退款', money(sales.refundYuan), '已从净销售额中扣除')}
        ${stat('算力积分余额', money(points.balanceYuan), '上架费从这里扣；余额不足该单直接不成立')}
        ${stat('推荐人分成', voucher.referrerYuan === '0.00' ? '无' : money(voucher.referrerYuan), '给买家邀请人的 5%，不归总仓')}
        ${stat('平台分成', money(voucher.platformYuan), '每笔 5%，仅记收入台账，不入会员账户')}
      </div>
      ${voucher.selfWarehouse ? `<div class="notice" style="margin:0 18px 16px">平台自营仓：成交款 90% 记「平台自营货款」台账，留在总账号（渔洲易选），<strong>不进入负责人会员的可花余额</strong>；5% 平台分成单独记一条。两者分科目统计，退款各自整笔冲销。</div>` : ''}
      ${Number(voucher.debtYuan) > 0 ? `<div class="notice" style="margin:0 18px 16px">退款时有 ${money(voucher.debtYuan)} 券已经花掉追不回来，挂在商户名下待追缴。</div>` : ''}
    </section>
    <section class="panel">
      <div class="panel-header">商品销量 <small>按成交快照统计，改价不影响历史</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>商品</th><th>卖出件数</th><th>成交金额（券）</th><th>成交单数</th></tr></thead>
          <tbody>${productRows || rowEmpty(4, '还没有成交记录，卖出后这里会出现销量。')}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="panel-header">订单流水 <small>最近 ${data.orders.length} 单</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>订单号</th><th>状态</th><th>件数</th><th>金额（券）</th></tr></thead>
          <tbody>${orderRows || rowEmpty(4, '还没有易货订单。')}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="panel-header">券账户流水 <small>最近 ${data.entries.length} 条${voucher.selfWarehouse ? '；自营仓成交不进会员券账户，故通常为空' : '，只含易货分账与冲回'}</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>变动</th><th>摘要</th><th>变动后余额</th><th>时间</th></tr></thead>
          <tbody>${entryRows || rowEmpty(4, '还没有券入账。')}</tbody>
        </table>
      </div>
    </section>
    <section class="panel">
      <div class="panel-header">算力积分流水 <small>上架费按成交额 ${(Number(points.accelFeeBps) / 100).toFixed(2)}% 从算力积分扣给平台，与券余额是两本账</small></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>变动</th><th>摘要</th><th>变动后余额</th><th>时间</th></tr></thead>
          <tbody>${pointsRows || rowEmpty(4, '还没有算力积分变动。')}</tbody>
        </table>
      </div>
    </section>`;
  }

  async function render() {
    if (accountId) return accountView(await api('barter/merchants/' + encodeURIComponent(accountId) + '/account'));
    overview = await api('barter');
    const pendingProducts = overview.products.filter(row => row.pendingReview);
    return `<div class="heading"><div><h1>易货专区</h1><p>商家入驻 → 线下核价登记 → 全额券交易 → 商家 90% / 推荐人 5% / 平台 5%（自营仓 90% 归平台台账）。</p></div><button class="button" data-barter-refresh>刷新</button></div>
      ${ruleCard(overview.rule, overview.stats)}
      ${ruleForm(overview.rule)}
      ${merchantFormCard()}
      ${reviewCard(pendingProducts)}
      ${productsCard(overview.products)}
      ${merchantsCard(overview.merchants, overview.statusLabels)}
      ${rewardsCard(overview.rewards)}`;
  }

  /* ------------------------------- 交互 ------------------------------- */

  document.addEventListener('submit', async event => {
    const form = event.target;
    if (!form || !form.id) return;
    if (form.id !== 'barter-rule-form' && form.id !== 'barter-merchant-form') return;
    event.preventDefault();
    if (saving) return;
    saving = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      if (form.id === 'barter-rule-form') {
        await api('barter', 'PUT', {
          version: overview.rule.version,
          enabled: data.enabled === '1',
          serviceFeeBps: Math.round(Number(data.serviceFeePercent) * 100),
          merchantBps: Math.round(Number(data.merchantPercent) * 100),
          referrerBps: Math.round(Number(data.referrerPercent) * 100),
          platformBps: Math.round(Number(data.platformPercent) * 100),
          accelFeeBps: Math.round(Number(data.accelFeePercent) * 100)
        });
        toast('易货规则已保存');
      } else {
        await api('barter/merchants', 'POST', {
          name: String(data.name || '').trim(),
          license: String(data.license || '').trim(),
          contact: String(data.contact || '').trim(),
          phone: String(data.phone || '').trim(),
          memberId: String(data.memberId || '').trim(),
          address: String(data.address || '').trim(),
          selfWarehouse: data.selfWarehouse === '1'
        });
        toast('入驻申请已录入');
      }
      await refresh();
    } catch (error) {
      toast(error.message);
    } finally {
      saving = false;
    }
  });

  document.addEventListener('click', async event => {
    const target = event.target;
    if (target.closest('[data-barter-refresh]')) { refresh(); return; }
    if (target.closest('[data-barter-back]')) { accountId = ''; await refresh(); return; }
    const accountBtn = target.closest('[data-barter-account]');
    if (accountBtn) { accountId = accountBtn.dataset.barterAccount; await refresh(); return; }

    const agreement = target.closest('[data-barter-agreement]');
    const suspend = target.closest('[data-barter-suspend]');
    const resume = target.closest('[data-barter-resume]');
    const exit = target.closest('[data-barter-exit]');
    const approve = target.closest('[data-barter-approve]');
    const reject = target.closest('[data-barter-reject]');
    const publish = target.closest('[data-barter-publish]');
    const unpublish = target.closest('[data-barter-unpublish]');
    const writeoff = target.closest('[data-barter-writeoff]');
    const warehouse = target.closest('[data-barter-warehouse]');
    const hit = agreement || suspend || resume || exit || approve || reject || publish || unpublish || writeoff || warehouse;
    if (!hit || busyId) return;

    const id = (agreement || suspend || resume || exit || approve || reject || publish || unpublish || writeoff || warehouse).dataset[
      agreement ? 'barterAgreement' : suspend ? 'barterSuspend' : resume ? 'barterResume' : exit ? 'barterExit' : approve ? 'barterApprove' : reject ? 'barterReject' : publish ? 'barterPublish' : unpublish ? 'barterUnpublish' : writeoff ? 'barterWriteoff' : 'barterWarehouse'
    ];
    busyId = id;
    try {
      if (agreement) {
        const signedNo = window.prompt('请填写《易货销售协议》编号', 'HT-');
        if (!signedNo || String(signedNo).trim().length < 2) { toast('协议编号至少 2 个字'); return; }
        await api('barter/merchants/' + id + '/agreement', 'POST', { version: 'v1', signedNo: String(signedNo).trim(), signedBy: '' });
        toast('协议签署已登记');
      } else if (suspend) {
        if (!window.confirm('暂停后该商户商品不可下单，确认继续？')) return;
        await api('barter/merchants/' + id + '/status', 'POST', { action: 'suspend', reason: '平台操作' });
        toast('商户已暂停');
      } else if (resume) {
        await api('barter/merchants/' + id + '/status', 'POST', { action: 'resume' });
        toast('商户已恢复经营');
      } else if (exit) {
        if (!window.confirm('退出将下架该商户全部商品并停止经营，确认继续？')) return;
        await api('barter/merchants/' + id + '/status', 'POST', { action: 'exit', reason: '退出清算' });
        toast('商户已退出清算');
      } else if (approve) {
        const input = document.querySelector('[data-barter-price="' + id + '"]');
        await api('barter/products/' + id + '/approve', 'POST', { approvedPriceYuan: String((input && input.value) || '').trim() });
        toast('已登记核定价并上架');
      } else if (reject) {
        const note = window.prompt('请填写驳回原因（需至少 2 个字）', '');
        if (!note || String(note).trim().length < 2) { toast('驳回原因至少 2 个字'); return; }
        await api('barter/products/' + id + '/reject', 'POST', { reviewNote: String(note).trim() });
        toast('已驳回，等待商家重新报价');
      } else if (publish) {
        await api('barter/products/' + id + '/status', 'POST', { status: 'normal' });
        toast('已上架');
      } else if (unpublish) {
        await api('barter/products/' + id + '/status', 'POST', { status: 'hidden' });
        toast('已下架');
      } else if (writeoff) {
        if (!window.confirm('确认这笔追不回的券已线下追缴完成，把它标记为已核销？')) return;
        await api('barter/rewards/' + id + '/writeoff', 'POST', {});
        toast('挂账已核销');
      } else if (warehouse) {
        const on = warehouse.dataset.barterWarehouseOn === '1';
        if (!window.confirm(on
          ? '标记为平台自营仓后，该商户之后成交的 90% 不再进入负责人会员账户，改记「平台自营货款」台账。确认继续？'
          : '取消自营仓标记后，之后成交的 90% 会正常进入负责人会员账户。确认继续？')) return;
        await api('barter/merchants/' + id + '/warehouse', 'POST', { selfWarehouse: on });
        toast(on ? '已标记为平台自营仓' : '已取消自营仓标记');
      }
      await refresh();
    } catch (error) {
      toast(error.message);
    } finally {
      busyId = '';
    }
  });

  return { render };
}
