import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { seedData } from './seed.mjs';
export const hashToken = token => createHash('sha256').update(token).digest('hex');
export function openStore(filename, root, initialPassword) {
  mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS entities(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,version INTEGER NOT NULL DEFAULT 1,created TEXT NOT NULL,updated TEXT NOT NULL,PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS identities(username TEXT PRIMARY KEY,salt TEXT NOT NULL,hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'admin',status TEXT NOT NULL DEFAULT 'normal',shop_id TEXT NOT NULL DEFAULT '',permissions TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,role TEXT NOT NULL,subject TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,member_id TEXT NOT NULL,state TEXT NOT NULL,total INTEGER NOT NULL,data TEXT NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT NOT NULL,action TEXT NOT NULL,target TEXT NOT NULL,created TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS orders_member ON orders(member_id,state);
    -- 待支付超时关单每 30 秒按 (state, created) 粗筛候选，没有这条索引会退化成全表扫
    CREATE INDEX IF NOT EXISTS orders_state ON orders(state,created);
    CREATE INDEX IF NOT EXISTS entity_kind ON entities(kind,deleted);`);
  // 多进程（cluster）共享同一个库时，写锁争用靠 busy_timeout 排队而不是直接报 SQLITE_BUSY。
  // synchronous=NORMAL 仅在显式开启时生效：WAL 下可显著提升写吞吐，代价是极端断电可能丢最后少量事务。
  if (process.env.FHBOSS_SQLITE_SYNC === 'normal') db.exec('PRAGMA synchronous=NORMAL');
  // 预编译语句复用：原来每次 get/all/setting 都重新 prepare，单次请求里几十次调用会明显放大开销。
  const statements = new Map();
  const prepare = sql => {
    let statement = statements.get(sql);
    if (!statement) { statement = db.prepare(sql); statements.set(sql, statement); }
    return statement;
  };
  // 老库的 identities 只有用户名/口令三列。后台引入只读监控账号后补 role/status，
  // 用 ALTER 就地升级，不动历史账号：默认 admin + normal，行为与升级前一致。
  const identityColumns = new Set(prepare('PRAGMA table_info(identities)').all().map(column => column.name));
  if (!identityColumns.has('role')) db.exec("ALTER TABLE identities ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
  if (!identityColumns.has('status')) db.exec("ALTER TABLE identities ADD COLUMN status TEXT NOT NULL DEFAULT 'normal'");
  // 多店入驻：商家管理员账号绑定一个店铺，登录后 /api/admin 只返回该店铺的数据。
  // 空字符串表示「全平台」（管理员与只读监控账号），行为与升级前完全一致。
  if (!identityColumns.has('shop_id')) db.exec("ALTER TABLE identities ADD COLUMN shop_id TEXT NOT NULL DEFAULT ''");
  // 特惠套餐的合作核销点账号：role=venue 时用 venue_id 绑定到 packageVenues 的一条记录，
  // 只能进场所核销端，不能进商家后台或总后台。空字符串表示「非场所账号」，与升级前一致。
  if (!identityColumns.has('venue_id')) db.exec("ALTER TABLE identities ADD COLUMN venue_id TEXT NOT NULL DEFAULT ''");
  // 按人配置权限：存 JSON {routes:[...],write:[...]}，空串表示按角色预设走。
  // 不升成单独的表，是因为权限永远跟账号同生共死，一张小表足够。
  if (!identityColumns.has('permissions')) db.exec("ALTER TABLE identities ADD COLUMN permissions TEXT NOT NULL DEFAULT ''");
  const now = () => new Date().toISOString();
  const decode = row => row ? { ...JSON.parse(row.data), id: row.id, version: row.version, createdAt: row.created, updatedAt: row.updated, deleted: Boolean(row.deleted) } : null;
  let transactionDepth = 0;
  const store = {
    db,
    all(kind, trash = false) { return prepare('SELECT * FROM entities WHERE kind=? AND deleted=? ORDER BY updated DESC,id').all(kind, trash ? 1 : 0).map(decode); },
    get(kind, id, includeDeleted = false) { const row = prepare('SELECT * FROM entities WHERE kind=? AND id=?').get(kind, id); return row && (!row.deleted || includeDeleted) ? decode(row) : null; },
    put(kind, id, data, expectedVersion) {
      const old = store.get(kind, id, true);
      if (expectedVersion !== undefined && old && old.version !== expectedVersion) throw Object.assign(new Error('资料已被另一窗口修改，请刷新后再保存'), { status: 409 });
      const saved = { ...data }; for (const key of ['id', 'version', 'createdAt', 'updatedAt', 'deleted']) delete saved[key];
      const time = now();
      prepare('INSERT INTO entities(kind,id,data,created,updated) VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,version=entities.version+1,updated=excluded.updated').run(kind, id, JSON.stringify(saved), old?.createdAt || time, time);
      return store.get(kind, id, true);
    },
    remove(kind, id, deleted = true) { prepare('UPDATE entities SET deleted=?,version=version+1,updated=? WHERE kind=? AND id=?').run(deleted ? 1 : 0, now(), kind, id); },
    setting(key, value) { if (value !== undefined) prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); return JSON.parse(prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || 'null'); },
    audit(actor, action, target) { prepare('INSERT INTO audit(actor,action,target,created) VALUES(?,?,?,?)').run(actor, action, target, now()); },
    // 可重入：内层调用直接复用外层事务（SQLite 不支持 BEGIN 嵌套）。
    // 内层抛错时由最外层统一 ROLLBACK，整段操作要么全成要么全败，不会留下半截账。
    transaction(fn) {
      if (transactionDepth > 0) return fn();
      transactionDepth++;
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } finally { transactionDepth--; }
    },
    // 口令校验同时看账号状态：停用的监控账号即使口令正确也登不进来。
    authenticate(username, password) { const record = prepare('SELECT * FROM identities WHERE username=?').get(username); const salt = record?.salt || 'invalid'; const hash = scryptSync(password, salt, 64); return Boolean(record && record.status !== 'disabled' && timingSafeEqual(hash, Buffer.from(record.hash, 'hex'))); },
    identity(username) { return prepare('SELECT username,role,status,shop_id AS shopId,permissions FROM identities WHERE username=?').get(username) || null; },
    identities() { return prepare("SELECT username,role,status,shop_id AS shopId,permissions FROM identities ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'viewer' THEN 1 ELSE 2 END,username").all(); },
    /** 场所账号绑定的核销点。单独取而不并进 identity()，是为了不改动后台账号接口的返回形状。 */
    identityVenue(username) { return prepare('SELECT venue_id AS venueId FROM identities WHERE username=?').get(username)?.venueId || ''; },
    /** 新建或重设后台账号；role 只接受 admin / merchant / viewer，状态默认 normal */
    saveIdentity(username, password, role = 'admin', status = 'normal', shopId = '', permissions = '') {
      const salt = randomBytes(16).toString('hex');
      const hash = scryptSync(password, salt, 64).toString('hex');
      // 重设密码时通常不带店铺与权限：空值不能把已有的绑定与勾选冲掉，
      // 否则商家改完密码就看不到自己的数据、员工改完密码权限归零。
      prepare("INSERT INTO identities(username,salt,hash,role,status,shop_id,permissions) VALUES(?,?,?,?,?,?,?) ON CONFLICT(username) DO UPDATE SET salt=excluded.salt,hash=excluded.hash,role=excluded.role,status=excluded.status,shop_id=CASE WHEN excluded.shop_id='' THEN identities.shop_id ELSE excluded.shop_id END,permissions=CASE WHEN excluded.permissions='' THEN identities.permissions ELSE excluded.permissions END").run(username, salt, hash, role, status, String(shopId || ''), String(permissions || ''));
      return store.identity(username);
    },
    /** 只改权限勾选，不动口令与角色 */
    setIdentityPermissions(username, permissions) { prepare('UPDATE identities SET permissions=? WHERE username=?').run(String(permissions || ''), username); return store.identity(username); },
    setIdentityShop(username, shopId) { prepare('UPDATE identities SET shop_id=? WHERE username=?').run(String(shopId || ''), username); return store.identity(username); },
    /** 场所账号绑定/解绑：只给 role=venue 的账号用，绑错会让人核不了自己的场所，必须显式设置。 */
    setIdentityVenue(username, venueId) { prepare('UPDATE identities SET venue_id=? WHERE username=?').run(String(venueId || ''), username); return store.identity(username); },
    setIdentityStatus(username, status) { prepare('UPDATE identities SET status=? WHERE username=?').run(status, username); return store.identity(username); },
    session(role, subject) { const token = randomBytes(32).toString('hex'); prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(hashToken(token), role, subject, Date.now() + 12 * 3600 * 1000); return token; },
    sessionFor(token) { if (!token || token.length > 200) return null; return prepare('SELECT role,subject,expires FROM sessions WHERE hash=? AND expires>?').get(hashToken(token), Date.now()) || null; },
    order(id) { const r = prepare('SELECT * FROM orders WHERE id=?').get(id); return r ? { ...JSON.parse(r.data), id: r.id, memberId: r.member_id, state: r.state, totalCents: r.total, total: (r.total / 100).toFixed(2), createdAt: r.created, updatedAt: r.updated } : null; },
    orders(memberId) { const rows = memberId ? prepare('SELECT id FROM orders WHERE member_id=? ORDER BY created DESC').all(memberId) : prepare('SELECT id FROM orders ORDER BY created DESC').all(); return rows.map(r => store.order(r.id)); },
    saveOrder(order) { const old = store.order(order.id); const body = { ...order }; for (const k of ['id', 'memberId', 'state', 'totalCents', 'total', 'createdAt', 'updatedAt']) delete body[k]; const time = now(); prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data,updated=excluded.updated').run(order.id, order.memberId, order.state, order.totalCents, JSON.stringify(body), old?.createdAt || time, time); return store.order(order.id); },
    id(prefix = '') { return prefix + randomUUID(); }
  };
  if (!prepare('SELECT 1 FROM identities LIMIT 1').get()) {
    if (!initialPassword || initialPassword.length < 8) { db.close(); throw new Error('首次启动需设置 FHBOSS_ADMIN_PASSWORD（至少 8 位），或运行 start-local.ps1'); }
    const salt = randomBytes(16).toString('hex');
    prepare("INSERT INTO identities(username,salt,hash,role,status) VALUES(?,?,?,'admin','normal')").run('admin', salt, scryptSync(initialPassword, salt, 64).toString('hex'));
  }
  if (!store.setting('seeded')) store.transaction(() => {
    for (const [kind, rows] of Object.entries(seedData(root))) for (const row of rows) store.put(kind, row.id, row);
    store.setting('shop', { shopname: '渔洲易选商城', avatar: '/assets/brand-yuzhou.png', keywords: '海鲜,礼盒', description: '绿色海鲜 · 品质优选', servicePhone: '', businessStatus: 'open', hours: '09:00–18:00', city: '', address: '', bio: '渔洲易选商城本地店铺' });
    store.setting('config', { categoryStyle: 'large', freightStrategy: 'max', expressProvider: 'wechat', welcome: '', sendName: '', sendPhone: '', sendAddress: '', returnName: '', returnPhone: '', returnAddress: '' });
    store.setting('seeded', true);
  });
  prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());
  return store;
}
