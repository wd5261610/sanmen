export function createGroupOpeningSettings({api,esc,toast,refresh}) {
  document.addEventListener('change',event=>{
    if(event.target.matches('[data-group-opening-mode]'))event.target.form.elements.dailyLimit.disabled=event.target.value!=='limited';
  });
  document.addEventListener('submit',async event=>{
    const form=event.target;if(form.id!=='group-opening-settings')return;event.preventDefault();
    const values=new FormData(form),mode=values.get('mode'),button=form.querySelector('button[type=submit]');button.disabled=true;
    try{
      await api('group-opening-rule','POST',{version:Number(values.get('version')),mode,dailyLimit:mode==='limited'?Number(values.get('dailyLimit')):null});
      toast(mode==='unlimited'?'已设置为不限开团次数':'已设置为每位团长每天最多'+values.get('dailyLimit')+'次');await refresh();
    }catch(error){toast(error.message);}finally{button.disabled=false;}
  });
  return{render(rule){
    return `<section class="panel group-opening-settings"><h2>团长每日开团次数</h2><p class="muted">每位团长在所有活动、所有档位的开团次数合计。按北京时间每日0点重新计算；建团成功即计数，到期未成团也占用次数。</p><form id="group-opening-settings"><input type="hidden" name="version" value="${esc(rule.version)}"><label>限制方式<select name="mode" data-group-opening-mode aria-label="每日开团限制方式"><option value="unlimited" ${rule.mode==='unlimited'?'selected':''}>不限次数</option><option value="limited" ${rule.mode==='limited'?'selected':''}>限制每天次数</option></select></label><label>每天最多开团次数<input name="dailyLimit" type="number" min="1" max="1000000" step="1" required value="${esc(rule.dailyLimit||1)}" ${rule.mode==='limited'?'':'disabled'} aria-label="每位团长每天最多开团次数"></label><button class="button blue" type="submit">保存开团次数设置</button></form><p class="muted">当前：${rule.mode==='unlimited'?'不限次数':'每位团长每天最多'+esc(rule.dailyLimit)+'次'}。保存后立即按当天已开次数计算剩余额度，已有团保持。</p></section>`;
  }};
}
