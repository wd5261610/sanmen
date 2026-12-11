/**
 * 会员消费准入：谁能买、谁只能看。
 *
 * 规则（2026-11-29 定稿）：
 *   - 平台只允许「会员」消费。所谓会员 = 已被老会员推荐进来的人；
 *   - 自己搜索进来、扫码进来但没走邀请码的人，可以浏览，但**不能下单、不能付款**；
 *   - 总账号「渔洲易选」是第一个会员，它自己不受限（后台调试与代下单会用到）。
 *
 * 落库字段：members.consumerStatus
 *   root    总账号，唯一一个
 *   active  已通过邀请绑定激活，可消费
 *   pending 未绑定推荐人，只能浏览（存量会员若从未绑定过邀请人，也归到这里）
 *
 * 为什么不直接看 inviterId 有没有值：
 *   存量库里本来就有大量 inviterId 为空的会员，直接改判会让他们的订单在没有任何提示的情况下被拒；
 *   而且「有没有上级」与「有没有资格」是两件事，将来若允许平台手工开通资格（比如线下签约客户），
 *   只需要把 consumerStatus 置为 active，不必编造一个推荐人。
 */
import { rootMemberId, isRootMember } from './root-account.mjs';
import { guestPurchaseAllowed } from './consumer-access.mjs';

/** 不给 domain.mjs 引入循环依赖，这里自带一个同形状的错误 */
const deny = message => {
  throw Object.assign(new Error(message), { status: 403, code: 'MEMBER_NOT_ACTIVATED' });
};

export const consumerStatusLabels = {
  root: '平台总账号',
  active: '已激活会员',
  pending: '待激活（未绑定推荐人）'
};

export function consumerStatusOf(member) {
  if (!member) return 'pending';
  if (isRootMember(member)) return 'root';
  // 只有显式标记 pending 的才算未激活。
  // 缺字段一律视为 active：后台录入、演示数据、各类测试都直接建会员，
  // 若把「没写这个字段」当成未激活，会把整条链路拦死；
  // 真正的未激活由微信注册与迁移脚本显式写入 pending。
  if (member.consumerStatus === 'pending') return 'pending';
  return 'active';
}

export function canConsume(member) {
  const status = consumerStatusOf(member);
  return status === 'root' || status === 'active';
}

/** 下单 / 付款前的统一门禁。返回会员行，便于调用方复用。 */
export function assertCanConsume(store, memberId) {
  const member = store.get('members', memberId);
  if (!member || member.status !== 'normal') deny('会员不可用，请联系平台');
  if (canConsume(member)) return member;
  // 平台可在后台把 consumerAccess 切成 open：此时未激活会员也能下单，
  // 邀请关系只用于计酬，不再作为准入门槛。封禁账号仍然被上面的 status 拦住。
  if (guestPurchaseAllowed(store)) return member;
  deny('平台仅对会员开放：请先完善会员身份后再下单');
}

/** 给小程序用的状态视图：不暴露内部字段，只说清楚能不能买、下一步做什么 */
export function memberGateView(member, guestAllowed = false) {
  const status = consumerStatusOf(member);
  const canBuy = status === 'root' || status === 'active' || guestAllowed;
  return {
    consumerStatus: status,
    consumerStatusLabel: consumerStatusLabels[status],
    canConsume: canBuy,
    needInvite: !canBuy,
    guestPurchaseAllowed: guestAllowed,
    inviteHint: canBuy ? '' : '请先完善会员身份，完成后即可下单'
  };
}

export { rootMemberId };
