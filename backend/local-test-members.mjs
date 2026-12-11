import { fail } from './domain.mjs';

// Reviewed local-only identities for the current ten-person manual group test.
const numbers = [1, 3, 4, 5, 6, 7, 8, 9, 10];
const testIds = numbers.map(n => 'group-test-20261019-' + String(n).padStart(8, '0'));
export const localTestMemberIds = ['demo-member', ...testIds];
export const isLocalTestIdentity = id => testIds.includes(id);
export function localTestMember(store, id) {
  if (!localTestMemberIds.includes(id)) fail('只能选择本轮本地测试会员', 403);
  const member = store.get('members', id);
  if (!member || member.status !== 'normal' || member.tenantId !== 'local-platform') fail('本地测试会员不可用', 403);
  if (id !== 'demo-member' && (member.source !== 'local' || member.memberId !== 'LOCAL-GROUP-TEST-' + id.slice(-8) || !member.memo?.includes('group-test-members-20261019-20'))) fail('本地测试会员批次不匹配', 403);
  return member;
}
export function localTestMemberRows(store) {
  return localTestMemberIds.flatMap(id => {
    try { const m = localTestMember(store, id); return [{ id, name: m.name, memberId: m.memberId, electronic: Number(m.electronic || 0).toFixed(2), consumption: Number(m.consumption || 0).toFixed(2) }]; }
    catch { return []; }
  });
}
