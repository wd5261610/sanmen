const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
const labels={accountType:'账户类型',bank:'银行',branch:'开户支行',account:'账号尾号',holder:'户名',phone:'联系电话',name:'姓名',identity:'证件资料',address:'联系地址'};
export function submittedDetails(raw) {
  let data;
  try { data=JSON.parse(raw || '{}'); } catch { return '<p>资料格式无法展示，请查看原始记录。</p>'; }
  const entries=Object.entries(data.fields || {});
  const images=(data.attachments || []).filter(a=>/^[a-f0-9-]{36}$/.test(a.id));
  return `<section class="submitted-details">${data.mode?'<p class="muted">本地提交资料 · 由后台审核，不代表外部开户、认证或正式签署。</p>':''}${data.rating!==undefined?`<p>反馈评分：${escape(data.rating)} / 5</p>`:''}${entries.length?`<dl>${entries.map(([key,v])=>`<div><dt>${escape(labels[key]||key)}</dt><dd>${escape(v==='private'?'对私账户':v==='corporate'?'对公账户':v||'未填写')}</dd></div>`).join('')}</dl>`:''}${images.length?`<div class="submitted-images">${images.map(a=>`<a href="/api/admin/member-media/${escape(a.id)}" target="_blank" rel="noopener"><img src="/api/admin/member-media/${escape(a.id)}" alt="${escape(a.label)}"><span>${escape(a.label)}</span></a>`).join('')}</div>`:''}${!entries.length&&!images.length&&data.rating===undefined?'<p class="muted">没有补充资料</p>':''}</section>`;
}
