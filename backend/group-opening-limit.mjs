import { fail } from './domain.mjs';

const dateOf = now => new Date(now + 8 * 3600000).toISOString().slice(0,10);
export function groupOpeningRule(store) {
  return store.setting('groupOpeningRule') || {version:0,mode:'unlimited',dailyLimit:null,timeZone:'Asia/Shanghai'};
}
export function configureGroupOpening(store,input,actor,now=Date.now()) {
  if(actor?.role!=='admin')fail('仅后台可设置每日开团次数',403);
  if(!input||typeof input!=='object'||Array.isArray(input))fail('设置资料格式不正确');
  return store.transaction(()=>{
    const old=groupOpeningRule(store);
    if(input.version!==old.version)fail('开团次数设置已更新，请刷新后重试',409);
    if(!['unlimited','limited'].includes(input.mode))fail('请选择不限次数或限制次数');
    if(input.mode==='limited'&&(!Number.isSafeInteger(input.dailyLimit)||input.dailyLimit<1||input.dailyLimit>1000000))fail('每日开团次数须为1至1000000的整数');
    const saved={version:old.version+1,mode:input.mode,dailyLimit:input.mode==='limited'?input.dailyLimit:null,timeZone:'Asia/Shanghai',updatedAt:new Date(now).toISOString(),updatedBy:actor.subject};
    store.setting('groupOpeningRule',saved);store.audit(actor.subject,'设置团长每日开团次数',saved.mode==='unlimited'?'不限次数':String(saved.dailyLimit));return saved;
  });
}
export function groupOpeningQuota(store,memberId,now=Date.now()) {
  const rule=groupOpeningRule(store),date=dateOf(now);
  // Include recycled and expired groups: creation succeeded and used a slot.
  // Old groups use their original creation time; no historical data is rewritten.
  const used=store.db.prepare("SELECT COUNT(*) AS n FROM entities WHERE kind='platformLotteryGroups' AND json_extract(data,'$.leader_id')=? AND COALESCE(json_extract(data,'$.source'),'')!='synthetic' AND COALESCE(NULLIF(json_extract(data,'$.openingDay'),''),date(created,'+8 hours'))=?").get(memberId,date).n;
  return{date,timeZone:rule.timeZone,mode:rule.mode,dailyLimit:rule.dailyLimit,used,remaining:rule.mode==='limited'?Math.max(0,rule.dailyLimit-used):null,ruleVersion:rule.version};
}
export function assertGroupOpeningAllowed(store,memberId,now=Date.now()) {
  const quota=groupOpeningQuota(store,memberId,now);
  if(quota.mode==='limited'&&quota.remaining===0)fail('今日开团次数已达上限（'+quota.dailyLimit+'次），请明日再开团',409);
  return quota;
}
