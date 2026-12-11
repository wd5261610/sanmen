/**
 * 退款自动对账（兜底「退款处理中」的售后单）
 *
 * 为什么需要：原路退款是异步的，钱退没退到账有三个信号源——
 *   ① 退款接口同步返回 SUCCESS（零钱多数如此）
 *   ② 退款回调 POST /api/pay/notify/wechat-refund
 *   ③ 主动查询 GET /v3/refund/domestic/refunds/{out_refund_no}
 * 回调会丢（网络、证书更换、nginx 变更），所以必须有 ③ 兜底。
 *
 * 扫描规则：
 *   - 只看 status=refunding 且有商户退款单号的售后单；
 *   - 发起未满 minAgeMs（默认 60 秒）的先跳过，给回调和微信内部状态留时间；
 *   - 一轮最多查 limit 条，避免微信接口限频；
 *   - 单条查询失败只记录，不中断整轮，也不改售后单状态（结果不确定不能乱动）。
 *
 * 幂等：落账仍由 finishWechatRefund 以售后单状态为闸门，
 * 因此「回调 + 查询 + 人工查询」重复触发也只会记一次账。
 */
import { syncWechatRefund, pushWechatRefund } from './wechat-refund.mjs';
import { syncOfflineWechatRefund, offlineRefundingOrders } from './offline-wechat-refund.mjs';

const DEFAULT_MIN_AGE_MS = 60 * 1000;
// 超过这个时长还在「退款处理中」，大概率需要人工去商户平台核对
const DEFAULT_STALE_MS = 24 * 60 * 60 * 1000;
const MAX_LIMIT = 50;

let running = false;

const ageOf = record => {
  const at = Date.parse(record.refundRequestedAt || record.approvedAt || record.updatedAt || '');
  return Number.isFinite(at) ? at : 0;
};

/**
 * 跑一轮对账。
 * @returns {{skipped:boolean, checked:number, settled:number, waiting:number, failed:number, stale:Array, rows:Array}}
 */
export async function reconcileRefunds(store, options = {}) {
  const empty = { skipped: true, checked: 0, settled: 0, waiting: 0, failed: 0, stale: [], rows: [] };
  // 单飞：上一轮还没跑完（微信接口慢）时直接跳过，避免同一单被并发查询后重复落账
  if (running) return empty;
  running = true;
  try {
    const now = options.now || Date.now();
    const minAgeMs = Number.isFinite(options.minAgeMs) ? options.minAgeMs : DEFAULT_MIN_AGE_MS;
    const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_STALE_MS;
    const limit = Math.max(1, Math.min(MAX_LIMIT, Number(options.limit) || 20));
    const subject = options.subject || 'refund-reconcile';

    // 商城售后单（refunds 表）与门店订单（offlineOrders 表）都要兜底：
    // 两者都可能出现「钱已退、本地还停在退款处理中」的情况
    const refunding = store.all('refunds').filter(row => row.status === 'refunding');
    const offline = offlineRefundingOrders(store);
    const offlineAge = order => Date.parse(order.wechatRefund?.requestedAt || order.wechatRefund?.updatedAt || '') || 0;
    const stale = [
      ...refunding
        .filter(row => !ageOf(row) || now - ageOf(row) >= staleMs)
        .map(row => ({ kind: 'mall', id: row.id, orderId: row.orderId, outRefundNo: String(row.outRefundNo || ''), since: row.refundRequestedAt || row.approvedAt || '', amount: row.amount || '' })),
      ...offline
        .filter(order => !offlineAge(order) || now - offlineAge(order) >= staleMs)
        .map(order => ({ kind: 'offline', id: order.id, orderId: order.id, outRefundNo: String(order.wechatRefund?.outRefundNo || ''), since: order.wechatRefund?.requestedAt || '', amount: Number(order.cashCents || 0) / 100 }))
    ];

    const candidates = [
      ...refunding
        .filter(row => String(row.outRefundNo || ''))
        .filter(row => !ageOf(row) || now - ageOf(row) >= minAgeMs)
        .slice(0, limit)
        .map(row => ({ kind: 'mall', id: row.id, orderId: row.orderId, outRefundNo: String(row.outRefundNo || '') })),
      ...offline
        .filter(order => !offlineAge(order) || now - offlineAge(order) >= minAgeMs)
        .slice(0, limit)
        .map(order => ({ kind: 'offline', id: order.id, orderId: order.id, outRefundNo: String(order.wechatRefund?.outRefundNo || '') }))
    ];

    const rows = [];
    for (const record of candidates) {
      try {
        if (record.kind === 'offline') {
          const saved = await syncOfflineWechatRefund(store, record.id, subject);
          rows.push({ ...record, ok: true, status: saved.state, refundCents: Number(saved.cashCents ?? 0) });
        } else {
          const saved = await syncWechatRefund(store, record.id, subject);
          rows.push({ ...record, ok: true, status: saved.status, refundCents: Number(saved.refundCents || 0) });
        }
      } catch (error) {
        // 查询失败可能是网络或微信临时故障：保持 refunding，等下一轮再查，不要改成待处理
        const message = error?.message || '查询失败';
        rows.push({ ...record, ok: false, status: 'refunding', error: message });
        // 在线支付未配置时整轮都没有意义，直接结束，避免每条刷一遍同样的错误
        if (/未配置|未启用/.test(message)) break;
      }
    }

    return {
      skipped: false,
      checked: rows.length,
      settled: rows.filter(row => row.ok && ['approved', 'refunded'].includes(row.status)).length,
      waiting: rows.filter(row => row.ok && row.status === 'refunding').length,
      failed: rows.filter(row => !row.ok).length,
      stale,
      rows
    };
  } finally {
    running = false;
  }
}

/** 测试用：重置单飞锁（避免上一个用例卡住影响下一个） */
export const resetReconcileLock = () => { running = false; };

// 拼团现金退款的自动重发节奏：同一笔最多试 24 次，两次之间至少隔 5 分钟。
// 覆盖随行付侧结算延迟（当天收、隔日才能退）的情况，又不至于每 30 秒打一次渠道。
const GROUP_REFUND_RETRY_GAP_MS = 5 * 60 * 1000;
const GROUP_REFUND_MAX_ATTEMPTS = 24;
const GROUP_REFUND_BATCH = 20;

/**
 * 拼团现金本金「本单活动结束即退」的失败重发。
 *
 * 开奖事务外已经立即发起过一次，这里兜的是那一次没发出去的情况：
 * 网络抖动、渠道临时故障、或对账查出「渠道侧没有这笔退款」后单子退回 pending。
 * 没有这一步，一次失败就会让退款单停在待处理等人工点按钮——
 * 规则写着「活动结束就退」，实际却要人盯，等于没做到。
 *
 * 幂等：复用同一条退款单、同一个商户退款单号（wechatOutRefundNo 由 refund.id 派生），
 * 渠道按单号去重，重复调用不会退两次。
 */
export function retryGroupPrincipalRefunds(store, { now = Date.now(), actor = { role: 'admin', subject: 'refund-retry' } } = {}) {
  const rows = store.all('refunds').filter(row => {
    if (row.type !== 'group-principal' || row.immediate !== true) return false;
    if (!['pending', 'refunding'].includes(row.status)) return false;
    // refunding 且没有任何错误 = 首次发起还在渠道里走，别插一脚；只有失败过的才重发
    if (row.status === 'refunding' && !row.refundError) return false;
    if (Number(row.refundAttempts || 0) >= GROUP_REFUND_MAX_ATTEMPTS) return false;
    const at = Date.parse(row.refundLastAttemptAt || row.refundRequestedAt || '');
    return !Number.isFinite(at) || now - at >= GROUP_REFUND_RETRY_GAP_MS;
  }).slice(0, GROUP_REFUND_BATCH);

  let queued = 0;
  for (const row of rows) {
    // 先回到「退款处理中」再发起：pushWechatRefund 只接受这个状态作为闸门
    store.put('refunds', row.id, {
      ...row, status: 'refunding', refundError: '',
      refundAttempts: Number(row.refundAttempts || 0) + 1,
      refundLastAttemptAt: new Date(now).toISOString()
    });
    // 发起失败要把原因留下来：pushWechatRefund 在「订单不存在/不可退」这类早退分支
    // 还没走到 markUncertain，不补这一笔就会留下「refunding 且无错误」的单，
    // 下一轮被当成「还在渠道里走」直接跳过，重试链就断在这里。
    pushWechatRefund(store, row.id, actor.subject).catch(error => {
      const latest = store.get('refunds', row.id);
      if (latest && latest.status === 'refunding' && !latest.refundError) store.put('refunds', row.id, { ...latest, refundError: String(error?.message || '退款未发起').slice(0, 300) });
    });
    queued++;
  }
  return { queued, scanned: rows.length };
}
