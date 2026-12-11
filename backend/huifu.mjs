import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fail } from './domain.mjs';

const endpoints = { prepay: '/v3/trade/payment/jspay', query: '/v4/trade/payment/scanpay/query', close: '/v2/trade/payment/scanpay/close', split: '/v2/trade/payment/delaytrans/confirm', splitQuery: '/v3/trade/payment/delaytrans/confirmquery', refund: '/v4/trade/payment/scanpay/refund', refundQuery: '/v4/trade/payment/scanpay/refundquery' };
const merchantId = value => /^[0-9A-Za-z]{1,32}$/.test(value);
const key = 'huifu:platform';
export const huifuShop = (store, scope) => scope && store.setting('huifu:shop:' + scope);
export const huifuDefault = store => store.setting('huifu:default') === true;
export function huifuSettings(store, input, actor) {
  const current = store.setting(key) || {};
  if (input === undefined) return { ...current, enabled: huifuDefault(store) };
  if (actor?.role !== 'admin') fail('仅平台管理员可设置汇付', 403);
  const config = Object.fromEntries(['sysId', 'productId', 'mno'].map(field => [field, String(input[field] ?? current[field] ?? '').trim()]));
  if (!Object.values(config).every(merchantId)) fail('请填写汇付系统号、产品号和平台商户号', 400);
  huifuKeys(config.sysId);
  if (store.all('platformShops').some(shop => huifuShop(store, shop.id)?.mno === config.mno)) fail('平台商户号不能与入驻商家相同', 400);
  store.setting(key, config);
  store.audit(actor.subject, '保存汇付收款配置', 'platform');
  return config;
}
export function saveHuifuShop(store, scope, input) {
  const mno = String(input.mno || '').trim(), percent = String(input.platformPercent ?? '').trim() || '0';
  const platform = store.setting(key);
  if (!platform) fail('请先保存平台汇付配置', 409);
  if (!merchantId(mno) || !/^\d{1,3}(?:\.\d{1,2})?$/.test(percent) || Number(percent) > 100) fail('请输入汇付商户号和 0 至 100 的分账比例', 400);
  if (platform.mno === mno || store.all('platformShops').some(shop => shop.id !== scope && huifuShop(store, shop.id)?.mno === mno)) fail('该汇付商户号已用于其他收款账户', 409);
  store.setting('huifu:shop:' + scope, { mno, platformPercent: Number(percent) });
}
export function chooseHuifu(store, scope, own) {
  const platform = store.setting(key), appId = process.env.FHBOSS_WECHAT_APPID || '';
  if (!platform || !/^wx[a-f0-9]{16}$/.test(appId)) fail('汇付平台或微信小程序配置未完成', 503);
  return { channel: 'huifu', profile: { ...platform, appId, mno: own?.mno || platform.mno }, scope, split: own?.platformPercent ? { receiver: platform.mno, bps: Math.round(own.platformPercent * 100), automatic: true } : null };
}
function huifuKeys(sysId) {
  const scoped = process.env.FHBOSS_HUIFU_SCOPED_SYS_ID;
  const names = ['FHBOSS_HUIFU_PRIVATE_KEY_FILE', 'FHBOSS_HUIFU_PUBLIC_KEY_FILE'];
  try {
    const [privateKey, publicKey] = names.map(name => {
      const file = process.env[scoped && sysId === scoped ? name + '_SCOPED' : name];
      if (!isAbsolute(file || '')) throw Error();
      return readFileSync(file);
    });
    const pair = { privateKey: createPrivateKey(privateKey), publicKey: createPublicKey(publicKey) };
    if (Object.values(pair).some(value => value.asymmetricKeyType !== 'rsa')) throw Error();
    return pair;
  } catch { fail('请先配置汇付 API 私钥和汇付验签公钥', 503); }
}
export const huifuCanonical = data => JSON.stringify(Object.fromEntries(Object.keys(data).sort().map(name => [name, data[name]])));
export const huifuDate = (time = Date.now()) => new Date(time + 28800000).toISOString().replace(/\D/g, '').slice(0, 8);
export function huifuClient(account, fetcher = fetch) {
  const keys = huifuKeys(account.sysId);
  return {
    valid(raw, signature) { return typeof signature === 'string' && verify('RSA-SHA256', Buffer.from(raw), keys.publicKey, Buffer.from(signature, 'base64')); },
    async call(action, data) {
      const signature = sign('RSA-SHA256', Buffer.from(huifuCanonical(data)), keys.privateKey).toString('base64');
      const response = await fetcher('https://api.huifu.com' + endpoints[action], { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sys_id: account.sysId, product_id: account.productId, sign: signature, data }) });
      if (!response.ok) fail('汇付接口暂不可用，请稍后核对原订单', 502);
      const packet = await response.json();
      if (!packet.data || typeof packet.data !== 'object' || Array.isArray(packet.data) || !this.valid(huifuCanonical(packet.data), packet.sign)) fail('汇付响应验签失败', 502);
      if (!['00000000', '00000100'].includes(packet.data.resp_code)) fail('汇付未受理：' + String(packet.data.resp_code || '').slice(0, 20), 502);
      return packet.data;
    }
  };
}
function notifyUrl(suffix = '') {
  let origin;
  try { origin = new URL(process.env.FHBOSS_HUIFU_NOTIFY_ORIGIN || process.env.FHBOSS_SXF_NOTIFY_ORIGIN); } catch { fail('未配置汇付通知域名', 503); }
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') fail('汇付通知域名必须是 HTTPS 站点地址', 503);
  return origin.origin + '/api/pay/notify/huifu' + suffix;
}
export async function huifuPrepay(trade, description, openid, startedAt) {
  const account = trade.account;
  const result = await huifuClient(account).call('prepay', { huifu_id: account.mno, req_seq_id: trade.outTradeNo, req_date: trade.reqDate, trans_amt: (trade.amountCents / 100).toFixed(2), trade_type: 'T_MINIAPP', goods_desc: (description || '商城订单').slice(0, 40), wx_data: JSON.stringify({ sub_appid: account.appId, sub_openid: openid }), delay_acct_flag: trade.splitRule ? 'Y' : 'N', time_expire: new Date(Date.parse(startedAt) + 29100000).toISOString().replace(/\D/g, '').slice(0, 14), notify_url: notifyUrl() });
  const info = JSON.parse(result.pay_info || 'null');
  if (result.req_seq_id !== trade.outTradeNo || result.huifu_id !== account.mno || !result.hf_seq_id || info?.appId !== account.appId || !/^prepay_id=\S+$/.test(info.package || '')) fail('汇付预下单结果与订单不匹配', 502);
  return { ordNo: trade.outTradeNo, uuid: result.hf_seq_id, payAppId: info.appId, payPackage: info.package, payTimeStamp: info.timeStamp, paynonceStr: info.nonceStr, paySignType: info.signType, paySign: info.paySign };
}
export async function queryHuifu(trade) {
  const result = await huifuClient(trade.account).call('query', { huifu_id: trade.account.mno, req_date: trade.reqDate, req_seq_id: trade.outTradeNo });
  if (result.huifu_id !== trade.account.mno || result.req_seq_id !== trade.outTradeNo || result.req_date !== trade.reqDate || (trade.channelId && result.hf_seq_id && result.hf_seq_id !== trade.channelId)) fail('汇付查单结果与原交易不符', 502);
  if (result.trans_stat === 'S' && (result.trade_type !== 'T_MINIAPP' || result.delay_acct_flag !== (trade.splitRule ? 'Y' : 'N') || !result.out_trans_id)) fail('汇付实收渠道或分账状态不符', 502);
  return { uuid: result.hf_seq_id, transactionId: result.out_trans_id, tranSts: ({ S: 'SUCCESS', F: 'CLOSED' })[result.trans_stat] || 'PAYING', payType: 'WECHAT', payWay: '03', oriTranAmt: result.trans_amt, payTime: result.end_time, huifuPendingAmount: result.unconfirm_amt };
}
export async function closeHuifu(trade, id) {
  const result = await huifuClient(trade.account).call('close', { huifu_id: trade.account.mno, req_date: huifuDate(), req_seq_id: id, org_req_date: trade.reqDate, org_req_seq_id: trade.outTradeNo });
  return result.huifu_id === trade.account.mno && result.req_seq_id === id && result.org_req_date === trade.reqDate && result.org_req_seq_id === trade.outTradeNo && result.org_trans_stat !== 'S' && result.trans_stat === 'S';
}
export async function confirmHuifu(trade, row, action, money) {
  const mno = trade.account.mno, client = huifuClient(trade.account);
  const expected = [{ huifu_id: row.receiver, div_amt: money(row.cents) }];
  if (row.huifuShopCents > 0) expected.push({ huifu_id: mno, div_amt: money(row.huifuShopCents) });
  const result = action === 'start' ? await client.call('split', { huifu_id: mno, req_date: row.reqDate, req_seq_id: row.id, org_req_date: trade.reqDate, org_req_seq_id: trade.outTradeNo, acct_split_bunch: JSON.stringify({ acct_infos: expected }) }) : await client.call('splitQuery', { huifu_id: mno, org_req_date: row.reqDate, org_req_seq_id: row.id });
  if (result.huifu_id !== mno || (action === 'start' ? result.req_seq_id !== row.id || result.org_req_seq_id !== trade.outTradeNo : result.org_req_seq_id !== row.id)) fail('汇付分账结果与原申请不符', 502);
  if (result.trans_stat === 'F') return 'failed';
  if (result.trans_stat !== 'S') return 'pending';
  const detail = JSON.parse(result.acct_split_bunch || 'null');
  const recipients = (Array.isArray(detail) ? detail : [detail]).flatMap(item => item?.acct_infos || []);
  if (recipients.length !== expected.length || expected.some(entry => !recipients.some(item => item.huifu_id === entry.huifu_id && item.div_amt === entry.div_amt))) fail('汇付分账收款方或金额待核对', 502);
  if (!result.hf_seq_id || (row.confirmId && row.confirmId !== result.hf_seq_id)) fail('汇付分账确认流水待核对', 502);
  return { state: 'succeeded', confirmId: result.hf_seq_id };
}

export function huifuRefundClient(store, trade, defaultCents, { stableNo, money, centsOf, readSplit }) {
  const bucket = 'suixingpayRefundRequests';
  const resultFor = (row, status) => ({ status, channel: 'huifu', outRefundNo: row.outRefundNo, refundCents: row.cents, refundId: row.refundId || '', ...(status === 'MANUAL_REVIEW' ? { message: '汇付分账退款状态需人工核对，勿重复退款：' + row.id } : {}) });
  async function refund(outRefundNo, cents) {
    if (!outRefundNo || !Number.isSafeInteger(cents) || cents <= 0 || cents > trade.amountCents) fail('汇付退款金额或退款单号无效', 409);
    const id = stableNo('RF', outRefundNo), client = huifuClient(trade.account);
    const existing = store.get(bucket, id);
    const split = existing ? null : await readSplit();
    const callback = existing ? '' : notifyUrl('-refund');
    const request = store.transaction(() => {
      const previous = store.get(bucket, id);
      if (previous) {
        if (previous.tradeId !== trade.id || previous.outRefundNo !== outRefundNo || previous.cents !== cents) fail('汇付原退款单与售后金额不符', 409);
        return { row: previous, submit: false };
      }
      const others = store.all(bucket).filter(item => item.tradeId === trade.id);
      const currentSplit = store.get('suixingpaySplits', stableNo('S', trade.id));
      if (currentSplit?.state === 'pending' || currentSplit?.version !== split?.version) fail('汇付分账状态已变化，请先核对再退款', 409);
      if (others.some(item => ['pending', 'manualReview'].includes(item.state))) fail('该汇付订单还有退款待核对', 409);
      const refunded = others.filter(item => item.state === 'succeeded').reduce((sum, item) => sum + item.cents, 0);
      if (refunded + cents > trade.amountCents) fail('累计退款超过汇付订单实收', 409);
      let allocation = [];
      if (split?.state === 'succeeded') {
        if (!split.confirmId || !Number.isSafeInteger(split.netCents) || split.netCents <= 0 || !Number.isSafeInteger(split.huifuShopCents) || split.huifuShopCents < 0) fail('缺少汇付原分账确认流水或金额，需先核对', 409);
        const prior = refunded - (trade.amountCents - split.netCents);
        if (prior < 0 || prior + cents > split.netCents) fail('汇付原分账金额与累计售后不符', 409);
        const prorate = (total, amount) => Number(BigInt(total) * BigInt(amount) / BigInt(split.netCents));
        allocation = [[split.receiver, split.cents], [trade.account.mno, split.huifuShopCents]].flatMap(([mno, total]) => {
          const amount = prorate(total, prior + cents) - prorate(total, prior);
          return amount ? [{ confirm_hf_seq_id: split.confirmId, huifu_id: mno, div_amt: money(amount) }] : [];
        });
      }
      return { row: store.put(bucket, id, { channel: 'huifu', tradeId: trade.id, outRefundNo, cents, allocation, followsSplit: split?.state === 'succeeded', reqDate: huifuDate(), state: 'pending', createdAt: new Date().toISOString() }), submit: true };
    });
    const { row, submit } = request;
    if (row.state !== 'pending') return resultFor(row, { succeeded: 'SUCCESS', failed: 'CLOSED', manualReview: 'MANUAL_REVIEW' }[row.state]);
    const common = { huifu_id: trade.account.mno };
    if (submit) {
      const accepted = await client.call('refund', { ...common, req_date: row.reqDate, req_seq_id: id, org_req_date: trade.reqDate, org_req_seq_id: trade.outTradeNo, ord_amt: money(cents), notify_url: callback, ...(row.allocation.length ? { acct_split_bunch: JSON.stringify({ confirm_acct_infos: row.allocation }) } : {}) });
      if (accepted.huifu_id !== common.huifu_id || (accepted.req_seq_id && accepted.req_seq_id !== id) || (accepted.org_req_seq_id && accepted.org_req_seq_id !== trade.outTradeNo)) fail('汇付退款受理结果与原单不符', 502);
      if (accepted.trans_stat !== 'S') return resultFor(row, 'PROCESSING');
    }
    const queried = await client.call('refundQuery', { ...common, org_req_date: row.reqDate, org_req_seq_id: id });
    if (queried.huifu_id !== common.huifu_id || queried.org_req_date !== row.reqDate || queried.org_req_seq_id !== id || centsOf(queried.ord_amt) !== cents || (queried.pay_channel && queried.pay_channel !== 'T')) fail('汇付退款查询结果与原单不符', 502);
    const extras = objectOf(queried.tx_metadata);
    const details = objectOf(queried.acct_split_bunch ?? extras?.acct_split_bunch)?.confirm_acct_infos;
    if (details && (!Array.isArray(details) || details.length !== row.allocation.length || !row.allocation.every(entry => details.some(item => item.confirm_hf_seq_id === entry.confirm_hf_seq_id && item.huifu_id === entry.huifu_id && item.div_amt === entry.div_amt)))) fail('汇付分账退回明细与退款单不符', 502);
    const pendingReturn = details?.some(item => item.confirm_refund_status === 'P');
    const failedReturn = details?.some(item => item.confirm_refund_status === 'F');
    let state = 'pending';
    if (queried.trans_stat === 'F' || failedReturn) state = row.followsSplit ? 'manualReview' : 'failed';
    else if (queried.trans_stat === 'S' && !pendingReturn) {
      if (!queried.org_hf_seq_id || (queried.actual_ref_amt != null && centsOf(queried.actual_ref_amt) !== cents)) fail('汇付实际退款金额或渠道流水未确认', 502);
      state = 'succeeded';
    }
    const latest = store.transaction(() => {
      const current = store.get(bucket, id);
      return current.state === 'pending' && state !== 'pending' ? store.put(bucket, id, { ...current, state, refundId: queried.org_hf_seq_id || '', updatedAt: new Date().toISOString() }, current.version) : current;
    });
    return resultFor(latest, { pending: 'PROCESSING', succeeded: 'SUCCESS', failed: 'CLOSED', manualReview: 'MANUAL_REVIEW' }[latest.state]);
  }
  return { enabled: true, channel: 'huifu', createRefund: ({ outRefundNo, refundCents }) => refund(outRefundNo, refundCents), queryRefund: outRefundNo => refund(outRefundNo, defaultCents) };
}
const objectOf = value => typeof value === 'string' ? JSON.parse(value || 'null') : value;
