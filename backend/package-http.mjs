/**
 * 特惠套餐权益包的 HTTP 入口，三组互相隔离：
 *
 *   /api/venue/*      合作方核销端（role=venue，只能碰自己场所与券码）
 *   /api/member/entitlements/*  会员看自己的券
 *   /api/platform/packages/*    平台配置与对账报表
 *
 * 场所端刻意**不返回**订单金额、会员手机号、其他场所数据：
 * 合作方需要知道的只是「这张券还能核什么、核了几次」，多给就是泄露。
 */
import { fail } from './domain.mjs';
import QRCode from 'qrcode';
import { entitlementSummary, entitlementsForOrder, venueInspect, venueRedeem, venueRedemptions, entitlementWorkspace } from './package-entitlements.mjs';
import { createVenueAccount, resetVenuePassword, setVenueAccountStatus, venueAccounts, venueProfile } from './package-venue.mjs';
import { packageVenues } from './package-venue.mjs';
import { createPackageSettlement, createSettlementsForAll, packageSettlement, packageSettlementAction, packageSettlements, settlementSummary } from './package-settlement.mjs';
import { notifyStatus } from './package-notify.mjs';
import { queueSettlementPrint, dispatchPrintJob, printJobView } from './print-dispatch.mjs';
import { createFeieClient, feieConfigFromEnv } from './feie-client.mjs';

/** 场所账号登录：发 Bearer 令牌，小程序端自行保存，不落 Cookie（合作方多在手机上用） */
export async function handleVenueLogin(store, input) {
  const username = typeof input?.username === 'string' ? input.username.trim() : '';
  const password = typeof input?.password === 'string' ? input.password : '';
  if (!username || !password) fail('请填写账号与密码');
  const identity = store.identity(username);
  if (!identity || identity.role !== 'venue' || !store.authenticate(username, password)) fail('账号或密码不正确', 401);
  if (identity.status !== 'normal') fail('账号已停用，请联系平台', 403);
  const profile = venueProfile(store, { role: 'venue', subject: username });
  return { token: store.session('venue', username), profile };
}

export function handleVenue(store, parts, url, method, input, actor, ok) {
  if (actor?.role !== 'venue') fail('请使用核销点账号登录', 401);
  const section = parts[2], id = parts[3], action = parts[4];
  if (section === 'profile' && !id && method === 'GET') { ok(venueProfile(store, actor)); return; }
  if (section === 'inspect' && !id && method === 'POST') { ok(venueInspect(store, actor, input?.code)); return; }
  if (section === 'redeem' && !id && method === 'POST') { ok(venueRedeem(store, actor, input)); return; }
  if (section === 'redemptions' && !id && method === 'GET') { ok(venueRedemptions(store, actor, url.searchParams)); return; }
  fail('核销接口不存在', 404);
}

export async function handleMemberEntitlements(store, parts, method, actor, ok) {
  const orderId = parts[3];
  if (!orderId && method === 'GET') { ok(entitlementSummary(store, actor.subject)); return; }
  if (orderId && !parts[4] && method === 'GET') {
    const view = entitlementsForOrder(store, decodeURIComponent(orderId), actor);
    // 每张券一个二维码：会员到店直接给店员扫，不用报单号。
    for (const ticket of view.tickets || []) {
      if (ticket.redemptionCode) ticket.qrImage = await QRCode.toDataURL(ticket.redemptionCode, { errorCorrectionLevel: 'M', margin: 2, width: 360 });
    }
    ok(view); return;
  }
  fail('权益接口不存在', 404);
}

export async function handlePackageAdmin(store, parts, url, method, input, actor, ok, clientFactory = () => createFeieClient(feieConfigFromEnv())) {
  if (actor?.role !== 'admin') fail('仅平台管理员可管理套餐权益', 403);
  const section = parts[3], id = parts[4], action = parts[5];
  if (section === 'workspace' && !id && method === 'GET') { ok(entitlementWorkspace(store, url.searchParams)); return; }
  if (section === 'templates' && !id && method === 'GET') {
    // 商品表单的模板下拉：只给 id / 名称 / 关键参数，不返回整表
    ok(store.all('packageTemplates').filter(row => row.source !== 'synthetic').map(row => ({
      id: row.id, name: row.name, ticketCount: row.ticketCount, bedNights: row.bedNights,
      mealCount: row.mealCount, fishingCount: row.fishingCount, validDays: row.validDays, status: row.status
    })));
    return;
  }
  if (section === 'venues' && !id && method === 'GET') {
    ok(packageVenues(store, true).map(v => ({ id: v.id, name: v.name, type: v.type, address: v.address, status: v.status })));
    return;
  }
  if (section === 'accounts' && !id && method === 'GET') { ok(venueAccounts(store, actor)); return; }
  if (section === 'accounts' && !id && method === 'POST') { ok(createVenueAccount(store, input, actor)); return; }
  if (section === 'accounts' && id && action === 'password' && method === 'POST') { ok(resetVenuePassword(store, decodeURIComponent(id), input, actor)); return; }
  if (section === 'accounts' && id && action === 'status' && method === 'POST') { ok(setVenueAccountStatus(store, decodeURIComponent(id), input?.status, actor)); return; }
  // 结算单：合作方按核销次数结算，单据要能打印给财务与合作方各留一份
  if (section === 'settlements' && id === 'batch' && method === 'POST') { ok(createSettlementsForAll(store, input, actor)); return; }
  if (section === 'settlements' && !id && method === 'GET') { ok({ rows: packageSettlements(store, url.searchParams), summary: settlementSummary(store) }); return; }
  if (section === 'settlements' && !id && method === 'POST') { ok(createPackageSettlement(store, input, actor)); return; }
  if (section === 'settlements' && id && !action && method === 'GET') { ok(packageSettlement(store, decodeURIComponent(id))); return; }
  if (section === 'settlements' && id && action === 'print' && method === 'POST') {
    // 打凭条：入队 + 立刻下发一次。机器离线时任务留 pending 由巡检补发，错误原样带回去给运营看。
    const settlement = packageSettlement(store, decodeURIComponent(id));
    const job = queueSettlementPrint(store, settlement, { deviceId: input?.deviceId, copies: input?.copies, includeLines: input?.includeLines, actor });
    const result = await dispatchPrintJob(store, job.id, { client: clientFactory() });
    ok({ job: printJobView(store.get('printJobs', job.id)), ...result });
    return;
  }
  if (section === 'settlements' && id && action && method === 'POST') { ok(packageSettlementAction(store, decodeURIComponent(id), action, input, actor)); return; }
  // 到期提醒的推送通道状态：没配订阅消息模板会明确告诉运营「只在站内展示」
  if (section === 'notify' && !id && method === 'GET') { ok(notifyStatus()); return; }
  fail('套餐权益接口不存在', 404);
}
