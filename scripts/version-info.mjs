#!/usr/bin/env node
/**
 * 代码版本标记工具（渔洲易选）
 *
 * 用途：
 *   node scripts/version-info.mjs --print                 打印将写入 VERSION 的内容
 *   node scripts/version-info.mjs --write <文件路径>       生成 VERSION 文件
 *   node scripts/version-info.mjs --verify [VERSION 路径]  校验当前目录与 VERSION 是否一致
 *
 * 指纹算法：
 *   纳入 admin/ backend/ miniprogram/ platform/ public/ scripts/ system/ 与 package*.json
 *   排除 node_modules、backend/local、backups、*.log、*.sqlite*、VERSION 本身
 *   每个文件算 sha256 -> 拼成「hash  相对路径」按路径排序 -> 再算一次 sha256
 *
 * 这样即使没有 git，也能判断线上文件是否等于某个已知状态；
 * --verify 能发现「部署后被直接改文件」的情况。
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const INCLUDE_DIRS = ['admin', 'backend', 'miniprogram', 'platform', 'public', 'scripts', 'system'];
const INCLUDE_FILES = ['package.json', 'package-lock.json'];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** 运行时产物不参与指纹计算 */
function skipped(relPosix) {
  if (relPosix === 'VERSION' || relPosix.startsWith('VERSION.')) return true;
  if (relPosix === 'node_modules' || relPosix.startsWith('node_modules/')) return true;
  if (relPosix.includes('/node_modules/')) return true;
  if (relPosix === 'backend/local' || relPosix.startsWith('backend/local/')) return true;
  if (relPosix.includes('/backups/') || relPosix.startsWith('backups/')) return true;
  if (/\.(log|sqlite|sqlite-wal|sqlite-shm|db-wal|db-shm)$/i.test(relPosix)) return true;
  return false;
}

async function walk(absDir, out) {
  let entries;
  try {
    entries = await readdir(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    const rel = toPosix(path.relative(ROOT, abs));
    if (skipped(rel)) continue;
    if (entry.isDirectory()) await walk(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 计算当前目录的代码指纹 */
async function fingerprint() {
  const files = [];
  for (const dir of INCLUDE_DIRS) {
    const abs = path.join(ROOT, dir);
    if (existsSync(abs)) await walk(abs, files);
  }
  for (const file of INCLUDE_FILES) {
    const abs = path.join(ROOT, file);
    if (existsSync(abs)) files.push(abs);
  }

  const rows = [];
  for (const abs of files) {
    const rel = toPosix(path.relative(ROOT, abs));
    rows.push({ rel, hash: sha256(await readFile(abs)) });
  }
  rows.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const joined = rows.map(r => `${r.hash}  ${r.rel}`).join('\n') + '\n';
  return { contentHash: sha256(joined), fileCount: rows.length };
}

export { fingerprint };

function readOption(args, name, fallback = '') {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

function isoWithOffset(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`
  );
}

function todayStamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function buildVersionText(meta, fingerprintResult) {
  const lines = [
    '# 渔洲易选 · 部署版本标记（由 scripts/version-info.mjs 生成，请勿手改）',
    '# 校验：node scripts/version-info.mjs --verify',
    `version=${meta.version}`,
    `release=${meta.release}`,
    `commit=${meta.commit || 'unknown'}`,
    `branch=${meta.branch || 'unknown'}`,
    `dirty_files=${meta.dirty}`,
    `content_hash=${fingerprintResult.contentHash}`,
    `file_count=${fingerprintResult.fileCount}`,
    `deployed_at=${meta.deployedAt}`,
    `deployed_by=${meta.deployedBy}`,
    `source=${meta.source}`
  ];
  return lines.join('\n') + '\n';
}

function parseVersionFile(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  return map;
}

async function main() {
  const args = process.argv.slice(2);
  const actual = await fingerprint();

  if (args.includes('--verify')) {
    const target = readOption(args, '--verify', path.join(ROOT, 'VERSION'));
    if (!existsSync(target)) {
      console.error(`FAIL  找不到 VERSION：${target}`);
      process.exit(2);
    }
    const meta = parseVersionFile(await readFile(target, 'utf8'));
    const expectedHash = meta.get('content_hash') || '';
    const expectedCount = meta.get('file_count') || '';
    const ok = expectedHash === actual.contentHash;

    console.log(`VERSION        ${target}`);
    console.log(`version        ${meta.get('version') || '(缺失)'}`);
    console.log(`commit         ${meta.get('commit') || '(缺失)'}`);
    console.log(`deployed_at    ${meta.get('deployed_at') || '(缺失)'}`);
    console.log(`记录的文件数   ${expectedCount || '(缺失)'}`);
    console.log(`实算的文件数   ${actual.fileCount}`);
    console.log(`记录的指纹     ${expectedHash.slice(0, 24)}...`);
    console.log(`实算的指纹     ${actual.contentHash.slice(0, 24)}...`);

    if (ok) {
      console.log(`OK    文件与 VERSION 完全一致（${actual.fileCount} 个文件）`);
      process.exit(0);
    }
    console.error('DRIFT 当前文件与 VERSION 记录不一致：可能部署后有人直接改过文件，或 VERSION 未随部署更新');
    process.exit(1);
  }

  const commit = readOption(args, '--commit', git(['rev-parse', '--short', 'HEAD']));
  const branch = readOption(args, '--branch', git(['rev-parse', '--abbrev-ref', 'HEAD']));
  const dirtyRaw = readOption(args, '--dirty', '');
  const dirty = dirtyRaw !== ''
    ? dirtyRaw
    : String(git(['status', '--porcelain']).split('\n').filter(Boolean).length);
  const release = readOption(args, '--release', path.basename(ROOT));
  const source = readOption(args, '--source', 'local-worktree');
  const deployedBy = readOption(args, '--by', process.env.USER || process.env.USERNAME || 'unknown');
  const deployedAt = readOption(args, '--at', isoWithOffset());
  const version = readOption(
    args,
    '--version-id',
    `${todayStamp()}-${commit || 'nolabel'}${Number(dirty) > 0 ? '-dirty' : ''}`
  );

  const text = buildVersionText(
    { version, release, commit, branch, dirty, deployedAt, deployedBy, source },
    actual
  );

  const writeTarget = readOption(args, '--write', '');
  if (writeTarget) {
    await writeFile(writeTarget, text, 'utf8');
    console.error(`WROTE ${writeTarget}  (${actual.fileCount} 个文件, ${actual.contentHash.slice(0, 12)}…)`);
    return;
  }

  process.stdout.write(text);
}

// current 是软链接时，Node 会把 ESM 的 import.meta.url 解析为真实路径，
// 而 process.argv[1] 仍是软链接路径，必须用 realpath 归一化后再比较。
const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  await main();
}
