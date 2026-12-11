import { randomBytes, scryptSync } from 'node:crypto';
import { fail } from './domain.mjs';

export function createPasswordChanger(store) {
  const attempts = new Map();
  return (actor, token, input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.currentPassword !== 'string' || !input.currentPassword.length || input.currentPassword.length > 500 ||
      typeof input.newPassword !== 'string' || input.newPassword.length < 8 || input.newPassword.length > 128 ||
      typeof input.confirmPassword !== 'string') fail('请填写原密码和8–128位的新密码');
    if (input.newPassword !== input.confirmPassword) fail('两次新密码不一致');
    if (input.newPassword === input.currentPassword) fail('新密码不能与原密码相同');
    const time = Date.now();
    const attempt = attempts.get(actor.subject) || { count: 0, until: time + 5 * 60000 };
    if (attempt.until <= time) { attempt.count = 0; attempt.until = time + 5 * 60000; }
    if (attempt.count >= 5) fail('原密码尝试过多，请5分钟后再试', 429);
    store.transaction(() => {
      // The request body is read asynchronously. Recheck the session inside the
      // transaction so a concurrent password change cannot reuse a revoked login.
      const session = store.sessionFor(token);
      // 只读监控账号也必须能改自己的密码，因此这里只校验「是后台账号本人」，不区分角色。
      if (!['admin', 'viewer'].includes(session?.role) || session.subject !== actor.subject) fail('请重新登录后台', 401);
      if (!store.authenticate(actor.subject, input.currentPassword)) {
        attempt.count++;
        attempts.set(actor.subject, attempt);
        fail('原密码不正确');
      }
      const salt = randomBytes(16).toString('hex');
      const hash = scryptSync(input.newPassword, salt, 64).toString('hex');
      const result = store.db.prepare('UPDATE identities SET salt=?,hash=? WHERE username=?').run(salt, hash, actor.subject);
      if (result.changes !== 1) fail('账号不存在', 409);
      store.db.prepare('DELETE FROM sessions WHERE role=? AND subject=?').run(session.role, actor.subject);
      store.audit(actor.subject, '修改后台密码', actor.subject);
    });
    attempts.delete(actor.subject);
    return { changed: true, reauthenticate: true };
  };
}
