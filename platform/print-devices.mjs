/**
 * 打印设备页（飞鹅云 · 核销小票）
 *
 * 只做「设备建档 + 验证」这一件事：录 SN/KEY、选纸型、绑门店、打测试页。
 * 核销自动出单在核销接口内部完成，这里不提供手工触发正式小票的入口 ——
 * 正式小票必须跟着真实核销走，否则会出现「没核销却有提货凭证」的漏洞。
 *
 * 安全口径：KEY 保存后不再回显明文，页面只显示首尾 2 位；UKEY 不在页面上出现。
 */
export function createPrintDevicesPage({ api, esc, toast, refresh }) {
  let meta = null, devices = [], stores = [], shops = [], jobs = [], editing = '', draft = null, busy = false, error = '';
  // 任务列表筛选：all / open（未出纸：待下发·已下发·失败·已失效）/ printed
  let jobFilter = 'all';

  const blank = () => ({ name: '', role: 'store', storeId: '', shopId: '', paperWidth: '58mm', cutter: false, sn: '', key: '', stubDuty: false, note: '' });

  const roleLabel = key => (meta?.roles.find(row => row.key === key) || {}).label || key || '—';
  const paperLabel = key => key === '80mm' ? '80mm（旧机型）' : '58mm';

  function statusTag(device) {
    if (device.status === 'hidden') return '<span class="badge hidden">已停用</span>';
    return '<span class="badge normal">启用</span>';
  }

  function deviceCard(device) {
    const storeText = device.role === 'store'
      ? esc(device.storeName || '未绑定门店')
      : device.storeName ? esc(device.storeName) : '<span class="muted">不绑门店</span>';
    // 归属商家店铺与门店是两回事：门店决定核销票从哪出，店铺决定商家发货的备货单从哪出。
    // 两个都绑的机器（商家的门店机）两列都有值，这是正常的。
    const shopText = device.shopId
      ? '<span class="badge normal">' + esc(device.shopName || device.shopId) + '</span>'
      : '<span class="muted">平台</span>';
    return `<tr>
      <td><strong>${esc(device.name)}</strong><br><small class="muted">${esc(device.sn)}</small></td>
      <td>${esc(roleLabel(device.role))}${device.stubDuty ? '<br><small class="muted">承担存根留底</small>' : ''}</td>
      <td>${storeText}</td>
      <td>${shopText}</td>
      <td>${esc(paperLabel(device.paperWidth))}<br><small class="muted">${device.cutter ? '带切刀' : '手撕'}</small></td>
      <td>${device.hasKey ? '<code>' + esc(device.keyMasked) + '</code>' : '<span class="badge pending">未填 KEY</span>'}</td>
      <td>${device.lastOnlineLabel ? esc(device.lastOnlineLabel) : '<span class="muted">未查询</span>'}</td>
      <td>${statusTag(device)}</td>
      <td class="actions-cell">
        <button class="button" data-print-test="${esc(device.id)}">测试打印</button>
        <button class="button" data-print-status="${esc(device.id)}">查在线</button>
        <button class="button" data-print-edit="${esc(device.id)}">编辑</button>
        <button class="button" style="color:#c34c45;border-color:#eed9d6" data-print-del="${esc(device.id)}">删除</button>
      </td>
    </tr>`;
  }

  function jobBadge(job) {
    const tone = { printed: 'normal', sent: 'pending', pending: 'pending', failed: 'hidden', expired: 'hidden', skipped: 'hidden' }[job.status] || 'pending';
    return `<span class="badge ${tone}">${esc(job.statusName)}</span>`;
  }

  function jobCard(job) {
    const time = String(job.createdAt || '').replace('T', ' ').slice(5, 16);
    const flags = [job.reprint ? '<small class="muted">补打</small>' : '', job.printSeq > 1 ? '<small class="muted">第 ' + job.printSeq + ' 次</small>' : ''].filter(Boolean).join(' ');
    return `<tr>
      <td>${esc(time)}</td>
      <td><strong>${esc(job.orderId)}</strong><br><small class="muted">${esc(job.deviceName || job.deviceRole)}</small></td>
      <td>${esc(job.copyName)} ${flags}</td>
      <td>${jobBadge(job)}${job.error ? '<br><small class="muted">' + esc(job.error) + '</small>' : ''}</td>
      <td>${job.attempts || 0}</td>
      <td class="actions-cell"><button class="button" data-print-reprint="${esc(job.id)}">补打</button></td>
    </tr>`;
  }

  function formHTML() {
    const value = draft;
    const isEdit = Boolean(editing);
    const roleOptions = (meta?.roles || []).map(row => `<option value="${esc(row.key)}" ${value.role === row.key ? 'selected' : ''}>${esc(row.label)}</option>`).join('');
    const storeOptions = stores.map(store => `<option value="${esc(store.id)}" ${value.storeId === store.id ? 'selected' : ''}>${esc(store.shopname || store.name || store.id)}</option>`).join('');
    // 平台主店（local-main）不出现在下拉里：它代表平台自营，备货单本来就出总台/仓库，
    // 列进去只会让人误以为「把这台机绑给平台」是必要操作。
    const shopOptions = (shops || []).filter(shop => shop.id !== 'local-main')
      .map(shop => `<option value="${esc(shop.id)}" ${value.shopId === shop.id ? 'selected' : ''}>${esc(shop.shopname || shop.name || shop.id)}</option>`).join('');
    // 全店统一 58mm，只有一种纸型时不再给下拉，避免误选把票面打歪。
    const paperList = meta?.papers || [];
    const paperField = paperList.length > 1
      ? `<label>纸型<select name="paperWidth">${paperList.map(row => `<option value="${esc(row.key)}" ${value.paperWidth === row.key ? 'selected' : ''}>${esc(row.label)}</option>`).join('')}</select></label>`
      : `<label>纸型<input value="${esc((paperList[0] || {}).label || '58mm（32 位 / 手撕）')}" disabled></label>`;
    return `<section class="panel blue-line">
      <div class="panel-header">${isEdit ? '编辑打印设备' : '新增打印设备'}<small>SN 与 KEY 在机器底部标签上</small></div>
      <form id="print-device-form" class="filters" style="align-items:flex-end;flex-wrap:wrap">
        <input type="hidden" name="id" value="${esc(editing)}">
        <label>设备名称<input name="name" value="${esc(value.name)}" placeholder="南山旗舰店·收银台" maxlength="60"></label>
        <label>设备角色<select name="role">${roleOptions}</select></label>
        <label>绑定门店<select name="storeId"><option value="">（不绑定）</option>${storeOptions}</select></label>
        <label>归属商家店铺<select name="shopId"><option value="">（平台 / 不绑定）</option>${shopOptions}</select></label>
        ${paperField}
        <label>打印机编号 SN<input name="sn" value="${esc(value.sn)}" placeholder="机器底部标签 SN" maxlength="32"></label>
        <label>打印机密钥 KEY<input name="key" value="" placeholder="${isEdit && value.hasKey ? '留空表示不修改（当前 ' + esc(value.keyMasked) + '）' : '机器底部标签 KEY'}" maxlength="60" autocomplete="off"></label>
        <label>切刀<select name="cutter"><option value="1" ${value.cutter ? 'selected' : ''}>带切刀</option><option value="0" ${value.cutter ? '' : 'selected'}>无切刀（手撕）</option></select></label>
        <label>承担存根留底<select name="stubDuty"><option value="1" ${value.stubDuty ? 'selected' : ''}>是</option><option value="0" ${value.stubDuty ? '' : 'selected'}>否</option></select></label>
        <label>备注<input name="note" value="${esc(value.note || '')}" placeholder="放哪、谁管" maxlength="200"></label>
        <button class="button blue" type="submit" ${busy ? 'disabled' : ''}>${isEdit ? '保存修改' : '保存设备'}</button>
        <button class="button" type="button" data-print-cancel>取消</button>
      </form>
    </section>`;
  }

  const notice = () => meta && !meta.configured
    ? `<div class="notice amber">云打印尚未就绪：${esc(meta.hint || '缺少 USER / UKEY')}。设备可以先建档，配好 .env 后再点「测试打印」验证。</div>`
    : '<div class="notice">先录设备，再打一张测试页确认 SN/KEY/纸型；核销成功后系统会按设备角色自动出客户联与存根联。</div>';

  function readForm(form) {
    const data = new FormData(form);
    const pick = key => String(data.get(key) || '').trim();
    return {
      name: pick('name'), role: pick('role') || 'store', storeId: pick('storeId'), shopId: pick('shopId'),
      paperWidth: pick('paperWidth') || '58mm', sn: pick('sn'), key: pick('key'),
      cutter: pick('cutter') !== '0', stubDuty: pick('stubDuty') === '1', note: pick('note'),
    };
  }

  document.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { printNew, printEdit, printTest, printStatus, printDel, printCancel, printReprint, printRetry, printFilter, printReprintAll } = button.dataset;
    try {
      if (printFilter !== undefined) {
        jobFilter = printFilter;
        await refresh();
        return;
      }
      if (printReprintAll !== undefined) {
        // 只补「本该出纸但没出」的：待下发 / 已下发未回执 / 失败 / 失效。
        // skipped（未出单）与 void（已作废）本来就不该有纸，补了反而是废纸。
        const failed = jobs.filter(job => ['pending', 'sent', 'failed', 'expired'].includes(job.status));
        if (!failed.length) { toast('没有未出纸的任务'); return; }
        if (!window.confirm('将为 ' + failed.length + ' 张未出纸任务各下发一次补打，确定继续？')) return;
        let okCount = 0, failCount = 0;
        for (const job of failed) {
          try {
            const result = await api('print/jobs/' + encodeURIComponent(job.id) + '/reprint', 'POST', {});
            if (result.ok) okCount++; else failCount++;
          } catch { failCount++; }
        }
        toast('补打已下发 ' + okCount + ' 张' + (failCount ? '，失败 ' + failCount + ' 张' : ''));
        await refresh();
        return;
      }
      if (printNew !== undefined) {
        editing = ''; error = '';
        draft = blank();
        draft.stubDuty = true;
        await refresh();
      } else if (printEdit) {
        const device = devices.find(row => row.id === printEdit);
        editing = printEdit; error = '';
        draft = { ...blank(), ...device, key: '' };
        await refresh();
      } else if (printCancel !== undefined) {
        draft = null; editing = ''; error = '';
        await refresh();
      } else if (printTest) {
        toast('正在发送测试页…');
        const result = await api('print/devices/' + encodeURIComponent(printTest) + '/test', 'POST', {});
        toast('测试页已下发（飞鹅任务 ' + result.taskId + '），请查看打印机');
        await refresh();
      } else if (printStatus) {
        const result = await api('print/devices/' + encodeURIComponent(printStatus) + '/status', 'POST', {});
        toast(result.label || (result.online ? '在线' : '离线'));
        await refresh();
      } else if (printReprint) {
        const result = await api('print/jobs/' + encodeURIComponent(printReprint) + '/reprint', 'POST', {});
        toast(result.ok ? '补打已下发（第 ' + result.job.printSeq + ' 次）' : '补打失败：' + (result.error || '未知原因'));
        await refresh();
      } else if (printRetry !== undefined) {
        const s = await api('print/jobs/retry', 'POST', {});
        toast('补发 ' + (s.sent || 0) + ' 张，确认打印 ' + (s.printed || 0) + ' 张' + (s.expired ? '，过期 ' + s.expired + ' 张' : ''));
        await refresh();
      } else if (printDel) {
        const device = devices.find(row => row.id === printDel);
        if (!device) return;
        if (!window.confirm('确定删除「' + device.name + '」？删除后该机器不再接收核销小票。')) return;
        await api('print/devices/' + encodeURIComponent(printDel), 'DELETE');
        toast('已删除设备');
        if (editing === printDel) { draft = null; editing = ''; }
        await refresh();
      }
    } catch (e) {
      error = e.message;
      toast(e.message);
      await refresh();
    }
  });

  document.addEventListener('submit', async event => {
    if (event.target.id !== 'print-device-form') return;
    event.preventDefault();
    const input = readForm(event.target);
    busy = true;
    try {
      if (editing) await api('print/devices/' + encodeURIComponent(editing), 'PUT', input);
      else await api('print/devices', 'POST', input);
      toast(editing ? '已保存设备' : '已新增设备，建议立刻测试打印');
      editing = ''; draft = null; error = '';
    } catch (e) {
      error = e.message;
      toast(e.message);
    } finally {
      busy = false;
      await refresh();
    }
  });

  return {
    async render() {
      try {
        const [metaData, list, shopRows, platformShopRows, jobRows] = await Promise.all([
          api('print/meta'),
          api('print/devices?all=1'),
          api('records/stores?limit=100'),
          // 商家店铺列表拉不到不影响设备管理，退化成「只能绑门店」即可
          api('records/platformShops?limit=100').catch(() => ({ rows: [] })),
          api('print/jobs?limit=200'),
        ]);
        meta = metaData;
        devices = list;
        stores = shopRows.rows || [];
        shops = platformShopRows.rows || [];
        jobs = jobRows || [];
      } catch (e) {
        return `<div class="notice error">${esc(e.message)} <button class="button" data-refresh>重试</button></div>`;
      }
      const active = devices.filter(device => device.status !== 'hidden');
      // 「未出纸」= 该有纸但还没确认打印：待下发 / 已下发未回执 / 下发失败 / 已失效。
      // skipped（未出单）与 void（已作废）不算，它们本来就不该有纸。
      const openJobs = jobs.filter(job => ['pending', 'sent', 'failed', 'expired'].includes(job.status));
      const shownJobs = jobFilter === 'open'
        ? openJobs
        : jobFilter === 'printed' ? jobs.filter(job => job.status === 'printed') : jobs;
      const rows = devices.length
        ? `<div class="table-wrap"><table><thead><tr><th>设备</th><th>角色</th><th>门店</th><th>归属店铺</th><th>纸型</th><th>KEY</th><th>最近状态</th><th>状态</th><th class="actions-head">操作</th></tr></thead><tbody>${devices.map(deviceCard).join('')}</tbody></table></div>`
        : '<div class="empty"><span>▤</span>还没有打印设备<p>先点「新增设备」，把机器底部的 SN 与 KEY 录进来。</p></div>';
      return `<div class="heading"><div><h1>打印设备</h1><p>核销小票与配送单的云打印机登记：门店机出客户联，总台与仓库保留存根；「配送单专用」只出备货/取消/退货/结算单，不参与核销。</p></div><div class="heading-actions"><button class="button blue" data-print-new>+ 新增设备</button></div></div>
        ${notice()}
        ${error ? `<div class="notice error">${esc(error)}</div>` : ''}
        ${draft ? formHTML() : ''}
        <section class="panel"><div class="panel-header">设备清单<small>${active.length} 台启用 / 共 ${devices.length} 台</small></div>${rows}</section>
        <section class="panel"><div class="panel-header">最近出单<small>共 ${jobs.length} 条 · 未出纸 ${openJobs.length} 张 · 点「补打」可重出一张，页脚印「第 N 次打印」</small><div style="display:flex;gap:6px;flex-wrap:wrap"><button class="button ${jobFilter === 'all' ? 'primary' : ''}" data-print-filter="all">全部</button><button class="button ${jobFilter === 'open' ? 'primary' : ''}" data-print-filter="open">未出纸 ${openJobs.length}</button><button class="button ${jobFilter === 'printed' ? 'primary' : ''}" data-print-filter="printed">已打印</button><button class="button" data-print-retry>立即补发</button><button class="button blue" data-print-reprint-all>一键补打未出纸</button></div></div>${shownJobs.length
          ? `<div class="table-wrap"><table><thead><tr><th>时间</th><th>订单 / 设备</th><th>联次</th><th>状态</th><th>次数</th><th class="actions-head">操作</th></tr></thead><tbody>${shownJobs.map(jobCard).join('')}</tbody></table></div>`
          : `<div class="empty"><span>▤</span>${jobs.length ? '当前筛选下没有记录' : '还没有出单记录'}<p>${jobs.length ? '切到「全部」看看其它状态。' : '核销成功后，系统会按设备角色自动出客户联与存根联。'}</p></div>`}</section>
        <section class="panel"><div class="panel-header">出单规则</div><div class="detail-grid" style="padding:20px">
          <div class="detail-field"><label>门店订单核销</label><div>门店机出客户联 · 总台收银台出存根联</div></div>
          <div class="detail-field"><label>总仓自提核销</label><div>总台收银台出客户联 · 仓库出存根联</div></div>
          <div class="detail-field"><label>客户联</label><div>交顾客，不签字</div></div>
          <div class="detail-field"><label>存根联</label><div>门店留底，客户签字 + 门店盖章</div></div>
          <div class="detail-field"><label>配送备货单</label><div>付款满延时（店铺配置里改）且未取消 → 优先出在「配送单专用」机；没有专用机才按发货方退回总台/仓库机。商家自己有机器时出商家那台</div></div>
          <div class="detail-field"><label>配送单补打窗口</label><div>这类票 24 小时内有效，打单机断电后重新开机仍会自动补出；核销小票只在 15 分钟内自动补</div></div>
          <div class="detail-field"><label>取消单</label><div>备货单已出纸后整单退款 → 出在原备货单那台机上，冲销原单；10 分钟内退款不出纸</div></div>
          <div class="detail-field"><label>结算单</label><div>点「发货」成功即出，带商家分账快照，交商家对账；备货单已经出过明细，所以发货时不再印「发货单」</div></div>
          <div class="detail-field"><label>退货单</label><div>已发货后退款通过 → 按审批金额印，部分退货标「已退 X/Y 件」</div></div>
        </div></section>
        <div class="notice">打印失败不回滚核销：订单状态与是否出纸是两件事，缺纸/离线时补打即可。KEY 保存后不再回显明文。</div>`;
    },
  };
}
