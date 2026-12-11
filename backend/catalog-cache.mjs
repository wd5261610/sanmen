import net from 'node:net';
import { createHash } from 'node:crypto';

// 单条命令 120ms 在高并发排队时必然误杀，放大到 1s；连接超时 500ms 足够本机 Redis。
const COMMAND_TIMEOUT_MS = 1000;
const CONNECT_TIMEOUT_MS = 500;
// 单条连接失败后的退避：只停这一条，其他连接继续服务；5s 后自动重连。
const RETRY_AFTER_MS = 5000;
const DEFAULT_POOL_SIZE = 4;
const MAX_POOL_SIZE = 16;

/**
 * 商品目录缓存：只实现 GET / SET，够用且没有外部依赖。
 *
 * 设计约束：
 * - 每个 worker 维护一个小连接池（默认 4 条），避免所有请求挤在一条连接上排队；
 * - Redis 不可用、超时、返回坏数据时一律当作“未命中”，绝不阻塞商城请求；
 * - 单条连接失败只退避该连接，其他连接继续用；全部不可用时直接失败，让上层回源；
 * - key 里的查询串做 SHA1 截断，避免任意查询参数把 key 长度和数量撑爆；
 * - socket 设为 unref，Redis 连接不会阻止进程退出。
 */
export function createCatalogCache({ url = 'redis://127.0.0.1:6379/0', ttl = 20, enabled = false, prefix = 'fhboss:catalog:v2', poolSize = DEFAULT_POOL_SIZE } = {}) {
  let host = '127.0.0.1';
  let port = 6379;
  let db = 0;
  let password = '';
  try {
    const target = new URL(url);
    host = target.hostname || host;
    port = Number(target.port) || 6379;
    db = Number((target.pathname || '/0').slice(1)) || 0;
    password = target.password ? decodeURIComponent(target.password) : '';
  } catch {
    enabled = false;
  }
  const ttlSeconds = Math.max(1, Math.floor(Number(ttl) || 20));
  // 软 TTL 到期后先返回旧数据并在后台刷新；硬 TTL 是 Redis 里保留旧值的上限。
  const hardTtlSeconds = Math.max(ttlSeconds, 120);
  const slotCount = Math.max(1, Math.min(MAX_POOL_SIZE, Math.floor(Number(poolSize) || DEFAULT_POOL_SIZE)));
  const refreshing = new Set();
  let clearTimer = null;
  let closed = false;
  let lastErrorAt = 0;
  let cursor = 0;
  const counters = { hits: 0, misses: 0, errors: 0 };

  const logError = error => {
    const now = Date.now();
    if (now - lastErrorAt < 60000) return;
    lastErrorAt = now;
    console.error('[catalog-cache] ' + (error?.message || error));
  };

  const parseReply = buf => {
    if (buf.length < 3) return null;
    const end = buf.indexOf('\r\n');
    if (end < 0) return null;
    const type = String.fromCharCode(buf[0]);
    const line = buf.subarray(1, end).toString();
    if (type === '+') return { value: line, used: end + 2 };
    if (type === '-') return { error: line, used: end + 2 };
    if (type === ':') return { value: Number(line), used: end + 2 };
    if (type === '$') {
      const length = Number(line);
      if (length === -1) return { value: null, used: end + 2 };
      const start = end + 2;
      if (buf.length < start + length + 2) return null;
      return { value: buf.subarray(start, start + length).toString(), used: start + length + 2 };
    }
    if (type === '*') {
      const count = Number(line);
      if (count === -1) return { value: null, used: end + 2 };
      let used = end + 2;
      const values = [];
      for (let i = 0; i < count; i++) {
        const item = parseReply(buf.subarray(used));
        if (!item) return null;
        values.push(item.value);
        used += item.used;
      }
      return { value: values, used };
    }
    return null;
  };

  const createSlot = index => {
    let socket = null;
    let buffer = Buffer.alloc(0);
    let pending = [];
    let readyPromise = null;
    let readyResolve = null;
    let readyReject = null;
    let disabledUntil = 0;

    const resetReady = () => {
      readyPromise = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
      readyPromise.catch(() => {});
    };
    resetReady();

    const fail = error => {
      if (socket) { socket.destroy(); socket = null; }
      buffer = Buffer.alloc(0);
      for (const item of pending.splice(0)) item.reject(error);
      if (readyReject) readyReject(error);
      disabledUntil = Date.now() + RETRY_AFTER_MS;
      logError(`#${index} ${error?.message || error}`);
    };

    const parse = () => {
      while (pending.length) {
        const reply = parseReply(buffer);
        if (!reply) break;
        buffer = buffer.subarray(reply.used);
        const item = pending.shift();
        if (reply.error) item.reject(new Error(reply.error)); else item.resolve(reply.value);
      }
    };

    const raw = args => new Promise((resolve, reject) => {
      if (!socket) return reject(new Error('redis not connected'));
      const timer = setTimeout(() => fail(new Error('redis command timeout')), COMMAND_TIMEOUT_MS);
      pending.push({
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      socket.write(`*${args.length}\r\n${args.map(arg => `$${Buffer.byteLength(String(arg))}\r\n${arg}\r\n`).join('')}`);
    });

    const connect = () => {
      if (!enabled || closed || socket || Date.now() < disabledUntil) return;
      resetReady();
      const next = net.connect({ host, port });
      socket = next;
      next.setNoDelay(true);
      next.setKeepAlive(true, 30000);
      const connectTimer = setTimeout(() => fail(new Error('redis connect timeout')), CONNECT_TIMEOUT_MS);
      next.once('connect', async () => {
        clearTimeout(connectTimer);
        try {
          if (password) await raw(['AUTH', password]);
          if (db) await raw(['SELECT', String(db)]);
          readyResolve();
        } catch (error) {
          fail(error);
        }
      });
      next.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); parse(); });
      next.on('error', error => { clearTimeout(connectTimer); fail(error); });
      next.on('close', () => { clearTimeout(connectTimer); if (socket === next) { socket = null; fail(new Error('redis closed')); } });
      next.unref();
    };

    return {
      async command(args) {
        if (!enabled || closed) throw new Error('cache disabled');
        if (Date.now() < disabledUntil) throw new Error('cache temporarily disabled');
        connect();
        await readyPromise;
        return raw(args);
      },
      close() {
        if (socket) { socket.destroy(); socket = null; }
      },
      get connected() { return Boolean(socket); },
      get available() { return enabled && !closed && Date.now() >= disabledUntil; }
    };
  };

  const slots = Array.from({ length: slotCount }, (_, index) => createSlot(index));

  // 轮询分配命令；某条连接失败只换下一条重试，不把整池判断为不可用。
  const command = async args => {
    if (!enabled || closed) throw new Error('cache disabled');
    let lastError = null;
    for (let attempt = 0; attempt < slots.length; attempt++) {
      const slot = slots[(cursor + attempt) % slots.length];
      if (!slot.available) continue;
      cursor = (cursor + attempt + 1) % slots.length;
      try {
        return await slot.command(args);
      } catch (error) {
        lastError = error;
      }
    }
    // 全部连接都在退避期：直接失败，让上层回源，避免每个请求都等连接超时。
    throw lastError || new Error('cache temporarily disabled');
  };

  const setValue = async (key, value) => {
    if (!enabled) return;
    try {
      await command(['SET', key, JSON.stringify({ at: Date.now(), data: value }), 'EX', String(hardTtlSeconds)]);
    } catch {
      counters.errors++;
    }
  };

  const clearKeys = async () => {
    if (!enabled || closed) return;
    try {
      let scanCursor = '0';
      do {
        const [next, keys] = await command(['SCAN', scanCursor, 'MATCH', `${prefix}:*`, 'COUNT', '500']);
        scanCursor = String(next);
        if (Array.isArray(keys) && keys.length) await command(['UNLINK', ...keys]);
      } while (scanCursor !== '0');
    } catch {
      counters.errors++;
    }
  };

  return {
    key(pathname, params = []) {
      const canonical = params
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([name, value]) => `${name}=${value}`)
        .sort()
        .join('&');
      return `${prefix}:${pathname}${canonical ? ':' + createHash('sha1').update(canonical).digest('hex').slice(0, 20) : ''}`;
    },
    async getOrLoad(key, load, { freshMs = ttlSeconds * 1000, staleMs = hardTtlSeconds * 1000 } = {}) {
      if (!enabled) return { value: await load(), state: 'BYPASS' };
      try {
        const rawValue = await command(['GET', key]);
        if (rawValue) {
          const entry = JSON.parse(rawValue);
          if (entry && entry.data !== undefined) {
            const age = Date.now() - Number(entry.at || 0);
            if (age <= freshMs) { counters.hits++; return { value: entry.data, state: 'HIT' }; }
            if (age <= staleMs) {
              counters.hits++;
              if (!refreshing.has(key)) {
                refreshing.add(key);
                // 延迟到响应写回之后再做刷新，否则 40ms 的目录扫描会阻塞当前请求的 flush。
                const timer = setTimeout(() => {
                  Promise.resolve().then(load).then(value => setValue(key, value)).catch(() => { counters.errors++; }).finally(() => refreshing.delete(key));
                }, 10);
                timer.unref();
              }
              return { value: entry.data, state: 'STALE' };
            }
          }
        }
      } catch {
        counters.errors++;
      }
      counters.misses++;
      const value = await load();
      await setValue(key, value);
      return { value, state: 'MISS' };
    },
    clear() { return clearKeys(); },
    clearSoon() {
      if (!enabled || closed || clearTimer) return;
      clearTimer = setTimeout(() => { clearTimer = null; clearKeys().catch(() => {}); }, 1000);
      clearTimer.unref();
    },
    close() {
      closed = true;
      if (clearTimer) clearTimeout(clearTimer);
      clearTimer = null;
      for (const slot of slots) slot.close();
    },
    snapshot() {
      return {
        ...counters,
        enabled,
        connected: slots.filter(slot => slot.connected).length,
        pool: slots.length,
        disabled: slots.filter(slot => !slot.available).length,
        refreshing: refreshing.size
      };
    }
  };
}
