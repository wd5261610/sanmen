// 图片变体服务：把后台上传的原始大图（动辄 0.5~2MB 的 PNG）按需缩放成列表/详情用的小图，
// 结果落在磁盘缓存里，同尺寸只算一次。
//
// 为什么要这一层：小程序图片组件拿到的是原图 URL，一屏双列瀑布流 6 张图就是 5~8MB，
// 4G 下要等好几秒；而列表卡片的实际显示宽度只有 340rpx（≈500 物理像素），
// 详情大图 1200 像素也足够。缩到目标宽度再编码，体积通常降到 1/10 ~ 1/20。
//
// URL 约定（扩展名即输出格式，小程序端只需要拼路径）：
//   /uploads/abc.png           原图（保持兼容，仍然可访问）
//   /uploads/s500/abc.jpg      宽 500 的 JPEG（无透明通道，适合商品图）
//   /uploads/s240/abc.webp     宽 240 的 WebP（体积最小，需要小程序 image 组件支持）
//
// 失败兜底：sharp 没装、图片损坏、尺寸档位非法，一律回落成原图，页面不会白块。

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';

/** 允许的尺寸档位：只认这几个值，避免有人拿 ?宽=9999 把 2 核小机器压垮 */
export const variantWidths = [120, 160, 240, 320, 400, 480, 500, 600, 720, 800, 1000, 1200, 1440];
export const variantFormats = ['jpg', 'jpeg', 'png', 'webp'];

const originalExtensions = ['jpg', 'jpeg', 'png', 'webp'];
const contentTypes = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
// 2 核机器：同时最多 2 个转码任务，其余排队，避免瞬时并发把 CPU 和内存吃满
const maxConcurrentJobs = 2;

let sharpLoader;
const inflight = new Map();
let activeJobs = 0;
const waiting = [];

function getSharp() {
  if (!sharpLoader) {
    sharpLoader = import('sharp')
      .then(module => module.default || module)
      .catch(error => {
        console.error('[image-variants] 未安装 sharp，图片将直接返回原图：' + error.message);
        return null;
      });
  }
  return sharpLoader;
}

async function withSlot(run) {
  if (activeJobs >= maxConcurrentJobs) await new Promise(resolve => waiting.push(resolve));
  activeJobs += 1;
  try { return await run(); }
  finally {
    activeJobs -= 1;
    const next = waiting.shift();
    if (next) next();
  }
}

const extOf = name => {
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(index + 1).toLowerCase() : '';
};
const stemOf = name => {
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(0, index) : name;
};

/**
 * 解析 /uploads/s<宽>/<文件名>.<格式>。
 * 不符合约定（含原图路径、越界文件名）返回 null，交给原图逻辑处理。
 */
export function parseVariantPath(pathname) {
  const match = /^\/uploads\/s(\d{2,4})\/([A-Za-z0-9][A-Za-z0-9._-]{0,120})$/.exec(String(pathname || ''));
  if (!match) return null;
  const width = Number(match[1]);
  const name = match[2];
  const format = extOf(name);
  if (!variantWidths.includes(width) || !variantFormats.includes(format)) return null;
  const stem = stemOf(name);
  if (!stem || stem.includes('..')) return null;
  return { width, stem, format: format === 'jpeg' ? 'jpg' : format, requested: name };
}

/** 在原图目录里找同名不同扩展名的源文件（上传时按真实格式定了扩展名） */
async function findOriginal(uploadRoot, stem) {
  for (const ext of originalExtensions) {
    const candidate = path.join(uploadRoot, stem + '.' + ext);
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {}
  }
  return null;
}

async function encode(sourceFile, targetFile, width, format) {
  const sharp = await getSharp();
  if (!sharp) return false;
  const temp = targetFile + '.' + process.pid + '-' + randomUUID() + '.tmp';
  try {
    const image = sharp(sourceFile, { failOn: 'none', limitInputPixels: 512 * 1024 * 1024 });
    const meta = await image.metadata();
    let pipeline = image.rotate();
    // 只缩不放：小图保持原样，避免糊成一片
    if (Number(meta.width) > width) pipeline = pipeline.resize({ width, withoutEnlargement: true, fit: 'inside' });
    if (format === 'webp') pipeline = pipeline.webp({ quality: 76, effort: 4 });
    else if (format === 'png') pipeline = pipeline.png({ compressionLevel: 9, palette: true });
    else pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 80, progressive: true, mozjpeg: true });
    await pipeline.toFile(temp);
    await rename(temp, targetFile);
    return true;
  } catch (error) {
    await unlink(temp).catch(() => {});
    console.error('[image-variants] 转码失败 ' + path.basename(sourceFile) + '：' + error.message);
    return false;
  }
}

/**
 * 确保某个变体已存在，返回缓存文件绝对路径；生成不了返回 null（调用方回落原图）。
 */
export async function ensureVariant({ uploadRoot, cacheRoot, width, stem, format }) {
  const formatName = format === 'jpeg' ? 'jpg' : format;
  if (!variantWidths.includes(Number(width)) || !variantFormats.includes(formatName)) return null;
  const dir = path.join(cacheRoot, 's' + width);
  const target = path.join(dir, stem + '.' + formatName);
  try {
    const info = await stat(target);
    if (info.isFile() && info.size > 0) return target;
  } catch {}
  const key = target;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const source = await findOriginal(uploadRoot, stem);
    if (!source) return null;
    await mkdir(dir, { recursive: true });
    const created = await withSlot(() => encode(source, target, Number(width), formatName));
    return created ? target : null;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

/** 小程序端/脚本用：把原图 URL 换成指定宽度的变体 URL */
export function variantUrl(url, width = 500, format = 'jpg') {
  const match = /^\/uploads\/([A-Za-z0-9][A-Za-z0-9._-]{0,120})$/.exec(String(url || ''));
  if (!match) return url;
  const formatName = format === 'jpeg' ? 'jpg' : format;
  if (!variantWidths.includes(Number(width)) || !variantFormats.includes(formatName)) return url;
  return '/uploads/s' + width + '/' + stemOf(match[1]) + '.' + formatName;
}

export const variantContentType = format => contentTypes[format === 'jpeg' ? 'jpg' : format] || 'image/jpeg';
