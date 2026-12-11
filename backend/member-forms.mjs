import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from './domain.mjs';

export const formKinds = ['merchant', 'bank', 'contract', 'preferences'];
const merchantFields = ['商户类型','商户名称','商户简称','类目','证件类型','法人姓名','法人手机号','邮箱','法人身份证号','身份证有效期（始）','身份证有效期（止）','经营省','经营市','经营区/县','详细地址','行业大类','所属行业','结算账户类型','结算卡归属省','结算卡归属市','开户行','结算户名','结算卡号','进件渠道'];
const fields = { merchant: merchantFields, bank: ['accountType','bank','branch','account','holder','phone'], contract: ['name','identity','address','phone'], preferences: ['banner','sound','vibration','screenshot','rotation','location'] };
export function cleanForm(kind, values) {
  if (!formKinds.includes(kind) || !values || typeof values !== 'object' || Array.isArray(values)) fail('表单资料无效');
  const result = {};
  for (const key of fields[kind]) if (values[key] !== undefined) {
    if (kind === 'preferences') { if (typeof values[key] !== 'boolean') fail('偏好设置格式不正确'); result[key] = values[key]; }
    else { if (typeof values[key] !== 'string' || values[key].length > 300) fail('字段过长或格式不正确：' + key); result[key] = values[key].trim(); }
  }
  return result;
}
export function cleanDetails(store, memberId, type, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('补充资料无效');
  const kind = { join: 'merchant', bank: 'bank', contract: 'contract' }[type];
  const result = kind ? { fields: cleanForm(kind, input.fields || {}) } : {};
  if (type === 'bank') {
    const f = result.fields;
    if (!['corporate','private'].includes(f.accountType) || !f.bank || !f.holder || !/^\d{4,30}$/.test(f.account || '')) fail('请完整填写银行账户资料');
    f.account = '****' + f.account.slice(-4);
  }
  if (input.rating !== undefined) { const n = Number(input.rating); if (!Number.isInteger(n) || n < 0 || n > 5) fail('评分须为0至5'); result.rating = n; }
  if (input.attachments !== undefined) {
    if (!Array.isArray(input.attachments) || input.attachments.length > 8) fail('最多上传8张图片');
    result.attachments = input.attachments.map(a => {
      if (!a || typeof a.id !== 'string') fail('图片资料无效');
      const row = store.get('memberUploads', a.id);
      if (!row || row.memberId !== memberId) fail('图片不存在',404);
      return { id: row.id, label: String(a.label || row.name).slice(0,60), url: '/api/admin/member-media/' + row.id };
    });
  }
  if (kind) result.mode = 'local-record';
  return result;
}
export async function saveMemberImage(store, directory, memberId, input) {
  if (typeof input.base64 !== 'string' || input.base64.length > 12 * 1024 * 1024) fail('图片需小于8MB');
  const bytes = Buffer.from(input.base64, 'base64');
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) fail('图片需小于8MB');
  let format;
  if (bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) format='png';
  else if (bytes[0]===255&&bytes[1]===216&&bytes[2]===255) format='jpeg';
  else if (bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP') format='webp';
  else fail('仅支持PNG、JPEG、WebP图片');
  if (store.all('memberUploads').filter(r=>r.memberId===memberId).length>=100) fail('本地图片空间已满，请联系后台');
  const id=randomUUID(), filename=id+'.'+format;
  await mkdir(directory,{recursive:true}); await writeFile(path.join(directory,filename),bytes);
  return store.put('memberUploads',id,{memberId,filename,mime:'image/'+format,name:String(input.name||'图片').slice(0,100)});
}
export async function memberImage(store,directory,id,memberId) {
  const r=store.get('memberUploads',id);
  if(!r || (memberId && r.memberId!==memberId)) fail('图片不存在',404);
  if(!/^[a-f0-9-]+\.(png|jpeg|webp)$/.test(r.filename)) fail('图片不存在',404);
  return {bytes:await readFile(path.join(directory,r.filename)),mime:r.mime};
}
