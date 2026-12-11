import { fail } from './domain.mjs';

// User-confirmed relationship counts, independent of purchases or placement.
export function customerRelations(store, memberId) {
  const member = store.get('members', memberId);
  if (!member) fail('会员不存在', 404);
  const rows = store.all('members').filter(row => !row.deleted && row.tenantId === member.tenantId).sort((a, b) => String(a.memberId || a.id).localeCompare(String(b.memberId || b.id), 'zh-CN', { numeric: true }));
  const byId = new Map(rows.map(row => [row.id, row]));
  const children = new Map();
  for (const row of rows) {
    if (row.id === row.inviterId || !byId.has(row.inviterId)) continue;
    const list = children.get(row.inviterId) || [];
    list.push(row); children.set(row.inviterId, list);
  }
  const person = (row, relationDepth) => ({
    id: row.id, name: row.name || row.memberId || '', memberId: row.memberId || '',
    level: row.level || '', createdAt: row.createdAt || '',
    source: row.source === 'synthetic' ? 'synthetic' : 'local',
    ...(relationDepth === undefined ? {} : { relationDepth })
  });
  const visited = new Set([memberId]), queue = [{ id: memberId, depth: 0 }], customers = [];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const parent = queue[cursor];
    for (const row of children.get(parent.id) || []) {
      if (visited.has(row.id)) continue;
      visited.add(row.id);
      customers.push(person(row, parent.depth + 1));
      queue.push({ id: row.id, depth: parent.depth + 1 });
    }
  }
  const friends = customers.filter(row => row.relationDepth === 1);
  const inviter = member.inviterId !== memberId && byId.get(member.inviterId);
  return {
    inviter: inviter ? person(inviter) : null,
    friends, customers,
    customerStats: { effectiveFriends: friends.length, effectiveCustomers: customers.length, totalCustomers: customers.length },
    customerStatsBasis: 'current-referral-network'
  };
}
