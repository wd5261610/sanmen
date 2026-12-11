import { randomBytes } from 'node:crypto';
import { fail } from './domain.mjs';

export function ensureUniqueMemberNumbers(store) {
  // Keep deleted members reserved too: historical documents retain their number.
  const duplicates = store.db.prepare(`SELECT count(*) AS n FROM (
    SELECT upper(trim(json_extract(data,'$.memberId'))) AS number FROM entities
    WHERE kind='members' AND json_type(data,'$.memberId')='text'
      AND length(trim(json_extract(data,'$.memberId')))>0
    GROUP BY number HAVING count(*)>1)`).get().n;
  if (duplicates) throw new Error('会员编号存在重复，请核对后再启用微信注册；未修改原会员');
  store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS members_public_number_unique
    ON entities(upper(trim(json_extract(data,'$.memberId'))))
    WHERE kind='members' AND json_type(data,'$.memberId')='text'
      AND length(trim(json_extract(data,'$.memberId')))>0;`);
}

export function nextMemberNumber(store, candidate = () => 'W' + randomBytes(8).toString('hex').toUpperCase()) {
  const exists = store.db.prepare(`SELECT 1 FROM entities WHERE kind='members'
    AND upper(trim(json_extract(data,'$.memberId')))=? LIMIT 1`);
  for (let attempt = 0; attempt < 16; attempt++) {
    const number = candidate();
    if (typeof number !== 'string' || !/^W[A-F0-9]{16}$/.test(number)) throw new Error('会员编号生成器返回异常');
    if (!exists.get(number)) return number;
  }
  fail('暂时无法分配会员编号，请稍后重试', 503);
}
