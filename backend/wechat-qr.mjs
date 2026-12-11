import { mkdir, readFile, writeFile, rename, lstat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inviteCodePattern } from './member-invitations.mjs';

const maxImageBytes = 2 * 1024 * 1024;
function unavailable(code) {
  throw Object.assign(new Error('邀请小程序码暂未就绪，请稍后重试'), { status: 503, ...(code ? { wechatCode: Number(code) } : {}) });
}
function imageType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  return '';
}
async function boundedBody(response, limit) {
  if (Number(response.headers?.get('content-length')) > limit) unavailable();
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > limit) unavailable();
    return bytes;
  }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) { await response.body.cancel?.().catch(() => {}); unavailable(); }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function createWechatQr({ appId, secret, environment = 'release', cacheDir, fetcher = fetch }) {
  if (!['trial', 'release'].includes(environment)) throw new Error('Invalid invitation QR environment');
  let token = '', until = 0, tokenRequest;
  const images = new Map(), pending = new Map();
  async function request(url, options) {
    try {
      const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) unavailable();
      return response;
    } catch (error) { if (error.wechatCode) throw error; unavailable(); }
  }
  async function accessToken() {
    if (token && until > Date.now()) return token;
    if (!tokenRequest) tokenRequest = (async () => {
      const response = await request(new URL('https://api.weixin.qq.com/cgi-bin/stable_token'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credential', appid: appId, secret, force_refresh: false })
      });
      let data;
      try { data = JSON.parse((await boundedBody(response, 8192)).toString()); } catch { unavailable(); }
      if (data.errcode) unavailable(data.errcode);
      if (typeof data.access_token !== 'string' || data.access_token.length < 16 || data.access_token.length > 2048
        || !Number.isFinite(data.expires_in) || data.expires_in < 1) unavailable();
      token = data.access_token;
      until = Date.now() + Math.max(1, Math.min(data.expires_in, 7200) - 60) * 1000;
      return token;
    })().finally(() => { tokenRequest = null; });
    return tokenRequest;
  }
  function result(bytes, generatedAt) {
    const mime = imageType(bytes);
    if (!mime || bytes.length > maxImageBytes) unavailable();
    return { mime, base64: bytes.toString('base64'), environment, generatedAt };
  }
  async function loadCached(file) {
    if (!file) return null;
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > maxImageBytes) unavailable();
      return result(await readFile(file), info.mtime.toISOString());
    } catch (error) { if (error.code === 'ENOENT') return null; unavailable(); }
  }
  async function generate(code) {
    const file = cacheDir && path.join(cacheDir, appId + '-' + environment + '-' + code + '.img');
    const cached = await loadCached(file);
    if (cached) return cached;
    for (let attempt = 0; attempt < 2; attempt++) {
      const credential = await accessToken();
      const endpoint = new URL('https://api.weixin.qq.com/wxa/getwxacodeunlimit');
      endpoint.searchParams.set('access_token', credential);
      const response = await request(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scene: 'i=' + code, page: 'pages/login/index', check_path: environment === 'release', env_version: environment, width: 430, auto_color: false, is_hyaline: false }) });
      const bytes = await boundedBody(response, maxImageBytes);
      if (!imageType(bytes)) {
        let data; try { data = JSON.parse(bytes.toString()); } catch { unavailable(); }
        if ([40001, 42001].includes(Number(data.errcode)) && attempt === 0) { token = ''; until = 0; continue; }
        unavailable(data.errcode);
      }
      const image = result(bytes, new Date().toISOString());
      if (file) {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        const info = await lstat(cacheDir);
        if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== 'win32' && (info.mode & 0o077))) unavailable();
        const temporary = file + '.' + randomUUID() + '.tmp';
        await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
        await rename(temporary, file);
      }
      return image;
    }
    unavailable();
  }
  function getQr(code) {
    if (typeof code !== 'string' || !inviteCodePattern.test(code)) return Promise.reject(Object.assign(new Error('邀请标识格式不正确'), { status: 400 }));
    code = code.toLowerCase();
    if (images.has(code)) return Promise.resolve(images.get(code));
    if (pending.has(code)) return pending.get(code);
    const job = generate(code).then(image => {
      if (images.size >= 64) images.delete(images.keys().next().value);
      images.set(code, image); return image;
    }).catch(error => { if (error.wechatCode) throw error; unavailable(); }).finally(() => pending.delete(code));
    pending.set(code, job); return job;
  }
  return { getQr, environment };
}
