/**
 * 飞鹅云打印 API 客户端（中国站）
 *
 * 官方文档：
 *   开放平台      https://www.feieyun.com/open/apidoc-cn.html
 *   接口 URL 迁移 https://help1.feieyun.com/docs/96C8PyrC
 *     ——旧共用入口 https://api.feieyun.cn/Api/Open/ 已于 2026-08-01 完全下线，
 *       新地址改为「接口名独立路径」：…/Api/Open/printMsg、…/Api/Open/queryPrinterStatus 等。
 *
 * 鉴权：sig = sha1(user + UKEY + stime)，40 位小写十六进制；stime 为 10 位秒级时间戳。
 * 参数：user / stime / sig / apiname 四个公共参数 + 各接口私有参数，application/x-www-form-urlencoded 表单提交。
 *
 * 设计原则（与 wechat-pay.mjs 一致）：
 * 1. 未配置 USER/UKEY 时 enabled=false，所有方法返回明确「未启用」错误，不抛底层异常；
 * 2. UKEY 只从环境变量/service 配置读，绝不写日志、绝不进接口响应；
 * 3. ret 码表只收录官方文档明确给出的部分，其它码原样透出 msg + ret，不猜含义；
 * 4. 打印是附属动作，任何失败都必须能被上层捕获后降级（重试 / 后台补打），不能拖垮核销主流程。
 */
import crypto from 'node:crypto';

/** 中国站接口路径（2026-01-15 起生效，旧共用入口已下线） */
export const FEIE_ORIGIN = 'https://api.feieyun.cn/Api/Open/';
export const feieEndpoints = {
  printMsg: 'printMsg',
  queryPrinterStatus: 'queryPrinterStatus',
  queryOrderState: 'queryOrderState',
  delPrinterSqs: 'delPrinterSqs',
  printerInfo: 'printerInfo',
  printerAddlist: 'printerAddlist',
};

/** 官方文档里能确认的返回码，其余不臆造 */
const retHints = {
  0: '成功',
  '-2': '账号未注册或 USER 填错，请核对飞鹅后台登录名',
};

export function describeFeieRet(ret, msg) {
  const hint = retHints[String(ret)];
  const detail = String(msg || '').trim();
  if (Number(ret) === 0) return '成功';
  if (hint && detail && detail !== hint) return hint + '（' + detail + '）';
  if (hint) return hint;
  // 未收录的码把服务端原话透出，运维据此去飞鹅后台核对，不做二次翻译。
  return '飞鹅返回错误：' + (detail || 'ret=' + ret);
}

export class FeieError extends Error {
  constructor(ret, msg, { httpStatus = 0, network = false } = {}) {
    super(describeFeieRet(ret, msg));
    this.name = 'FeieError';
    this.ret = ret;
    this.rawMessage = String(msg || '');
    this.httpStatus = httpStatus;
    this.network = network;
    // 网络抖动/5xx 可以退避重试；参数、鉴权、设备类错误重试无意义
    this.retryable = network || httpStatus >= 500;
  }
}

/** sig = sha1(user + UKEY + stime)，40 位小写 */
export function feieSignature(user, ukey, stime) {
  return crypto.createHash('sha1').update(String(user) + String(ukey) + String(stime)).digest('hex');
}

/** 当前秒级时间戳（10 位）。抽成函数便于测试固定时间。 */
export function feieStime(now = Date.now()) {
  return String(Math.floor(now / 1000));
}

export function feieConfigFromEnv() {
  return {
    user: process.env.FHBOSS_FEIE_USER || '',
    ukey: process.env.FHBOSS_FEIE_UKEY || '',
    origin: process.env.FHBOSS_FEIE_ORIGIN || FEIE_ORIGIN,
    disabled: process.env.FHBOSS_FEIE === '0',
    timeoutMs: Number(process.env.FHBOSS_FEIE_TIMEOUT_MS) || 8000,
  };
}

/**
 * @param {{user?:string, ukey?:string, origin?:string, disabled?:boolean, timeoutMs?:number}} options
 * @param {typeof fetch} fetcher 注入 mock 便于测试
 */
export function createFeieClient(options = {}, fetcher = fetch) {
  const user = String(options.user || '').trim();
  const ukey = String(options.ukey || '').trim();
  const origin = String(options.origin || FEIE_ORIGIN).replace(/\/?$/, '/');
  const timeoutMs = Number(options.timeoutMs) || 8000;
  const enabled = !options.disabled && Boolean(user && ukey);

  function requireEnabled() {
    if (enabled) return;
    throw Object.assign(new Error('飞鹅云打印未配置：请在服务器 .env 填写 FHBOSS_FEIE_USER 与 FHBOSS_FEIE_UKEY'), { status: 503, code: 'FEIE_DISABLED' });
  }

  /** 统一请求：表单编码 + JSON 解析 + ret 判定 */
  async function request(name, params = {}, now = Date.now()) {
    requireEnabled();
    const stime = feieStime(now);
    // URL 走分流后的独立路径（…/Api/Open/printMsg），而 form 里的 apiname 仍是老写法
    // Open_printMsg —— 两者不是同一个值：只把 URL 换新、apiname 跟着换，
    // 飞鹅会返回「参数错误 : 接口名称错误」。
    const apiname = 'Open_' + name;
    const body = new URLSearchParams({
      user, stime, sig: feieSignature(user, ukey, stime), apiname,
      ...Object.fromEntries(Object.entries(params).map(([key, value]) => [key, value == null ? '' : String(value)])),
    });
    let response;
    try {
      response = await fetcher(origin + feieEndpoints[name], {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new FeieError('NETWORK', '飞鹅接口请求失败：' + (error.message || error.name), { network: true });
    }
    const text = await response.text();
    if (!response.ok) throw new FeieError('HTTP_' + response.status, text.slice(0, 200), { httpStatus: response.status });
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      // 飞鹅在 debug=1 或网关异常时会返回 HTML/纯文本，原样带出去便于排查
      throw new FeieError('BAD_JSON', '返回值不是 JSON：' + text.slice(0, 200), { httpStatus: response.status });
    }
    const ret = payload?.ret;
    if (String(ret) !== '0') throw new FeieError(ret, payload?.msg || '', { httpStatus: response.status });
    return payload;
  }

  return {
    enabled,
    user,
    origin,
    /**
     * 打印小票。content 为飞鹅排版标签字符串，上限 5000 字节（按 UTF-8 计）。
     * @returns {Promise<{taskId:string, payload:object}>} taskId 为飞鹅订单 ID，用于查打印结果
     */
    async printMsg({ sn, content, times = 1, expired } = {}) {
      requireEnabled();
      const printerSn = String(sn || '').trim();
      const body = String(content || '');
      if (!printerSn) throw Object.assign(new Error('缺少打印机编号 SN'), { status: 400 });
      if (!body.trim()) throw Object.assign(new Error('打印内容为空'), { status: 400 });
      const bytes = Buffer.byteLength(body, 'utf8');
      if (bytes > 5000) throw Object.assign(new Error('打印内容 ' + bytes + ' 字节，超过飞鹅 5000 字节上限'), { status: 400 });
      const payload = await request('printMsg', {
        sn: printerSn, content: body, times: Math.max(1, Number(times) || 1),
        ...(expired ? { expired: String(expired) } : {}),
      });
      return { taskId: String(payload?.data ?? ''), payload };
    },

    /** 设备在线状态：返回 {online, label, raw}。飞鹅返回中文句子，如「在线，工作状态正常。」 */
    async printerStatus(sn) {
      requireEnabled();
      const payload = await request('queryPrinterStatus', { sn: String(sn || '').trim() });
      const raw = String(payload?.data ?? '');
      return { online: raw.includes('在线') && !raw.includes('离线'), label: raw || '未知', raw };
    },

    /** 订单是否已打印成功（飞鹅侧 true/false） */
    async orderState(taskId) {
      requireEnabled();
      // 官方私有参数名是全小写 orderid，写成 orderId 会返回「订单ID不能为空」
      const payload = await request('queryOrderState', { orderid: String(taskId || '').trim() });
      return { printed: String(payload?.data) === 'true', raw: payload?.data };
    },

    /** 清空待打印队列：设备离线积压时用，避免上线后一次性冲出几十张 */
    async clearQueue(sn) {
      requireEnabled();
      const payload = await request('delPrinterSqs', { sn: String(sn || '').trim() });
      return { ok: true, payload };
    },

    /** 在飞鹅账号下添加设备（SN#KEY#备注），用于后台录机后自动建档 */
    async addPrinter(sn, key, remark = '') {
      requireEnabled();
      const payload = await request('printerAddlist', { printerContent: [String(sn || '').trim(), String(key || '').trim(), remark].join('#') + '#' });
      const ok = Array.isArray(payload?.data?.ok) ? payload.data.ok : [];
      const no = Array.isArray(payload?.data?.no) ? payload.data.no : [];
      return { ok, no, added: ok.length > 0 };
    },
  };
}
