// 测试券发放/清零。目标余额语义：给多少就是「补到多少」，重复执行不会重复加。
// 用法（线上）：
//   sudo -u fhboss /opt/fhboss-node/bin/node --experimental-sqlite /srv/fhboss/scripts/test-voucher-grant.mjs \
//     --db=/srv/fhboss/data/mall.sqlite --member=诗和远方 --electronic=2000 --consumption=2000
//   加 --apply 才真正写库；不加只打印将要发生的变化。
//   上线前清零：同样的命令加 --clear --apply（把这两个账户扣到 0，不动消费积分）。
import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const argv = process.argv.slice(2);
const flag = name => argv.includes('--' + name);
const opt = (name, fallback) => {
  const hit = argv.find(a => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const apply = flag('apply');
const clear = flag('clear');
const memberKey = opt('member', '');
const dbFile = opt('db', '');
const appRoot = opt('app-root', existsSync(path.join(import.meta.dirname, '..', 'backend', 'store.mjs'))
  ? path.resolve(import.meta.dirname, '..')
  : '/srv/fhboss/current');

if (!memberKey || !dbFile) {
  console.error('缺少参数：--member=<会员id|会员号|姓名> --db=<mall.sqlite 路径>');
  process.exit(2);
}
if (!existsSync(dbFile)) {
  console.error('数据库不存在：' + dbFile);
  process.exit(2);
}

const targets = [];
if (clear) {
  targets.push(['currency_cny', 'electronic', 0], ['currency_xfq', 'consumption', 0]);
} else {
  for (const [currency, field] of [['currency_cny', 'electronic'], ['currency_xfq', 'consumption']]) {
    const raw = opt(field, null);
    if (raw !== null) targets.push([currency, field, raw]);
  }
}
if (!targets.length) {
  console.error('没有要处理的账户：用 --electronic=2000 --consumption=2000，或 --clear');
  process.exit(2);
}

const { accountUnits, accountScale } = await import(pathToFileURL(path.join(appRoot, 'backend', 'account-amount.mjs')).href);
// 账户内部单位是 1/10000 元，打印一律换算回元，避免把 units 当元看。
const yuan = units => (units / accountScale).toFixed(2);

function readMembers() {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare("SELECT id,data FROM entities WHERE kind='members' AND deleted=0").all()
      .map(row => ({ id: row.id, ...JSON.parse(row.data) }));
  } finally {
    db.close();
  }
}

const matches = readMembers().filter(m => m.id === memberKey || m.memberId === memberKey || m.name === memberKey);
if (matches.length !== 1) {
  console.error(matches.length ? '匹配到多个会员，请改用会员 id：' + matches.map(m => m.id + '/' + m.name).join('、') : '没有找到会员：' + memberKey);
  process.exit(2);
}
const member = matches[0];

const plan = targets.map(([currency, field, raw]) => {
  const before = accountUnits(member[field] || 0);
  const target = clear ? 0 : accountUnits(String(raw));
  return { currency, field, before, target, delta: target - before };
}).filter(row => row.delta !== 0);

console.log(JSON.stringify({
  mode: apply ? 'apply' : 'dry-run',
  member: { id: member.id, memberId: member.memberId, name: member.name },
  now: { electronic: String(member.electronic ?? 0), consumption: String(member.consumption ?? 0), quota: String(member.quota ?? 0) },
  plan: plan.map(row => ({
    account: row.field,
    before: yuan(row.before),
    target: yuan(row.target),
    change: (row.delta > 0 ? '+' : '-') + yuan(Math.abs(row.delta))
  }))
}, null, 2));

if (!plan.length) {
  console.log('余额已经是目标值，无需处理。');
  process.exit(0);
}
if (!apply) {
  console.log('这是预演。确认无误后加 --apply 执行。');
  process.exit(0);
}

const { openStore } = await import(pathToFileURL(path.join(appRoot, 'backend', 'store.mjs')).href);
const { postAccountExact } = await import(pathToFileURL(path.join(appRoot, 'backend', 'platform-accounts.mjs')).href);

const store = openStore(dbFile, appRoot);
const actor = { role: 'admin', subject: 'user-requested-test-voucher' };
const serviceId = (clear ? 'test-voucher-clear-' : 'test-voucher-grant-') + member.id.slice(-8) + '-' + Date.now();
const label = clear ? '上线前测试券清零' : '测试券发放（用户要求，上线前清零）';

try {
  const result = store.transaction(() => {
    const live = store.get('members', member.id);
    const postings = [];
    for (const row of plan) {
      const before = accountUnits(live[row.field] || 0);
      const delta = row.target - before;
      if (delta === 0) continue;
      const log = postAccountExact(store, live.id, row.currency, delta, 'sys', serviceId,
        label + '：' + row.field + ' ' + yuan(before) + ' → ' + yuan(row.target), actor);
      postings.push({ account: row.field, units: delta, logId: log.id, before: yuan(before), after: yuan(row.target) });
    }
    const after = store.get('members', member.id);
    store.audit(actor.subject, label, member.id + ' ' + serviceId);
    return { serviceId, postings, after: { electronic: String(after.electronic ?? 0), consumption: String(after.consumption ?? 0), quota: String(after.quota ?? 0) } };
  });
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
} catch (error) {
  console.error('失败：' + (error.message || error));
  process.exit(1);
} finally {
  store.db.close();
}
