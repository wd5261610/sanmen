#!/usr/bin/env bash
# 渔洲易选 · 原子发布脚本（在服务器上运行）
#
# 做五件事：
#   1. 把 --source 目录的代码复制成新的 release（node_modules 用硬链接复用，不重装）
#   2. 写入 VERSION（含 commit、部署时间、代码指纹）
#   3. 原子切换 /srv/fhboss/current 软链
#   4. 重启 fhboss 并做健康检查
#   5. 健康检查失败自动切回上一个 release
#
# 用法：
#   sudo /srv/fhboss/scripts/deploy-release.sh --source /srv/fhboss/incoming \
#        --commit 5b089d1 --branch main --dirty 0 --by lsj
#
# 可选参数：
#   --release-id <id>   指定 release 名（默认 年月日-时分秒）
#   --keep <n>          保留最近 n 个 release（默认 5）
#   --dry-run           只打印将要做什么，不做任何改动
#   --no-restart        只切链不重启（调试用，会跳过健康检查）

set -Eeuo pipefail

APP_ROOT="/srv/fhboss"
RELEASES="$APP_ROOT/releases"
CURRENT="$APP_ROOT/current"
SHARED="$APP_ROOT/shared"
NODE_BIN="/opt/fhboss-node/bin/node"
SERVICE="fhboss"
HEALTH_URL="http://127.0.0.1:5198/api/health"

SOURCE=""
RELEASE_ID=""
COMMIT=""
BRANCH=""
DIRTY=""
BY=""
KEEP=5
DRY_RUN=0
NO_RESTART=0

while [ $# -gt 0 ]; do
  case "$1" in
    --source)     SOURCE="${2:-}"; shift 2 ;;
    --release-id) RELEASE_ID="${2:-}"; shift 2 ;;
    --commit)     COMMIT="${2:-}"; shift 2 ;;
    --branch)     BRANCH="${2:-}"; shift 2 ;;
    --dirty)      DIRTY="${2:-}"; shift 2 ;;
    --by)         BY="${2:-}"; shift 2 ;;
    --keep)       KEEP="${2:-}"; shift 2 ;;
    --dry-run)    DRY_RUN=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    -h|--help)    sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

log() { printf '%s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { echo "✗ $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "需要 root 权限运行（sudo）"
[ -n "$SOURCE" ] || die "缺少 --source 参数"
[ -d "$SOURCE" ] || die "源代码目录不存在：$SOURCE"
[ -d "$SOURCE/backend" ] || die "源代码目录不像项目根（缺 backend/）：$SOURCE"
[ -d "$SOURCE/miniprogram" ] || die "源代码目录不像项目根（缺 miniprogram/）：$SOURCE"
command -v rsync >/dev/null || die "缺少 rsync"

OLD_RELEASE="$(readlink -f "$CURRENT" 2>/dev/null || true)"
[ -n "$OLD_RELEASE" ] && [ -d "$OLD_RELEASE" ] || die "当前 release 异常：$CURRENT"

RELEASE_ID="${RELEASE_ID:-$(date +%Y%m%d-%H%M%S)}"
NEW_RELEASE="$RELEASES/$RELEASE_ID"

[ -e "$NEW_RELEASE" ] && die "release 已存在，请换一个 --release-id：$NEW_RELEASE"

log "源目录    $SOURCE"
log "当前版本  $OLD_RELEASE"
log "新版本    $NEW_RELEASE"
[ "$DRY_RUN" -eq 1 ] && log "模式      干跑（不做任何改动）"

if [ "$DRY_RUN" -eq 0 ]; then
  mkdir -p "$NEW_RELEASE"
fi

log "① 复制代码"
RSYNC_ARGS=(
  -a --delete
  --exclude '.git/'
  --exclude 'node_modules/'
  --exclude '.env'
  --exclude 'VERSION'
  --exclude 'backend/local/'
  --exclude 'scripts/publish-local.sh'
  --exclude 'output/'
  --exclude 'tests/'
  --exclude 'deploy/'
  --exclude 'docs/'
  --exclude 'archive/'
  --exclude 'preview/'
  --exclude '*.log'
  --exclude '*.sqlite*'
  --exclude 'project.private.config.json'
  --exclude '*.docx'
  --exclude '*.xlsx'
  --exclude '~$*'
  --exclude '.DS_Store'
  --exclude '其它商品/'
  --exclude '渔老板资料/'
  --exclude 'yuBOSS/'
  --exclude 'README.md'
)

if [ "$DRY_RUN" -eq 1 ]; then
  # rsync 干跑需要一个已存在的目标目录，跑完立刻删掉
  mkdir -p "$NEW_RELEASE"
  rsync "${RSYNC_ARGS[@]}" --dry-run --itemize-changes "$SOURCE/" "$NEW_RELEASE/" | head -40
  rmdir "$NEW_RELEASE" 2>/dev/null || true
  log "（干跑结束，未写入任何文件）"
  exit 0
fi

rsync "${RSYNC_ARGS[@]}" "$SOURCE/" "$NEW_RELEASE/"

log "② 复用依赖与共享数据"
if [ -d "$OLD_RELEASE/node_modules" ]; then
  cp -al "$OLD_RELEASE/node_modules" "$NEW_RELEASE/node_modules"
else
  log "   警告：旧 release 没有 node_modules，新版本将缺失依赖"
fi
ln -sfn "$SHARED/.env" "$NEW_RELEASE/.env"

# 关键：数据库路径由代码里的 process.cwd() 推导（root/backend/local/mall.sqlite），
# 必须把 backend/local 链到 release 之外的 data 目录，否则新 release 会自建空库并灌入演示种子。
log "   链接 backend/local -> $APP_ROOT/data"
rm -rf "$NEW_RELEASE/backend/local"
ln -sfn "$APP_ROOT/data" "$NEW_RELEASE/backend/local"

[ -f "$APP_ROOT/data/mall.sqlite" ] || die "找不到数据库 $APP_ROOT/data/mall.sqlite，中止发布"
[ -L "$NEW_RELEASE/backend/local" ] || die "backend/local 软链创建失败，中止发布"

chown -R fhboss:fhboss "$NEW_RELEASE"
chmod 755 "$NEW_RELEASE"

log "③ 写入 VERSION"
"$NODE_BIN" --experimental-sqlite "$NEW_RELEASE/scripts/version-info.mjs" \
  --write "$NEW_RELEASE/VERSION" \
  --release "$RELEASE_ID" \
  --commit "${COMMIT:-unknown}" \
  --branch "${BRANCH:-unknown}" \
  --dirty "${DIRTY:-0}" \
  --by "${BY:-deploy-script}" \
  --source "${SOURCE}" 2>&1 | grep -v Experimental || true
chown fhboss:fhboss "$NEW_RELEASE/VERSION"
[ -s "$NEW_RELEASE/VERSION" ] || die "VERSION 写入失败"

rollback() {
  log "✗ 健康检查未通过，回滚到 $OLD_RELEASE"
  ln -sfn "$OLD_RELEASE" "$CURRENT.new"
  mv -Tf "$CURRENT.new" "$CURRENT"
  systemctl restart "$SERVICE" || true
  sleep 3
  if curl -fsS --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; then
    log "回滚完成，旧版本已恢复服务"
  else
    log "回滚后仍不健康，请立即人工介入"
  fi
  exit 4
}

log "④ 切换 current"
ln -sfn "$NEW_RELEASE" "$CURRENT.new"
mv -Tf "$CURRENT.new" "$CURRENT"
log "   current -> $(readlink -f "$CURRENT")"

if [ "$NO_RESTART" -eq 1 ]; then
  log "已跳过重启（--no-restart），服务仍在跑旧代码"
  exit 0
fi

log "⑤ 重启服务并健康检查"
systemctl restart "$SERVICE" || rollback

healthy=0
for i in $(seq 1 20); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done
[ "$healthy" -eq 1 ] || rollback

# 健康检查只能证明端口活着，看不出"连到空库"。
# 这里再核一次真实业务数据：在售商品总数为 0 视为数据库错位，直接回滚。
# 不查"首页商品数"——提审期间可能为合规把首页/某几个专区的商品整体下架，那不代表库错了。
log "   校验业务数据"
product_total="$(curl -fsS --max-time 5 "http://127.0.0.1:5198/api/shop/products?pageSize=1" 2>/dev/null | "$NODE_BIN" -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);const v=j.data&&(j.data.total!==undefined?j.data.total:(j.data.rows||[]).length);process.stdout.write(String(v||0))}catch{process.stdout.write('0')}})" 2>/dev/null || echo 0)"
if [ "${product_total:-0}" -lt 1 ]; then
  log "✗ 在售商品总数为 0，疑似数据库路径错位（连到了空库）"
  rollback
fi
log "   在售商品总数：$product_total"

log "✓ 发布成功，健康检查与业务校验均通过"
echo "----- VERSION -----"
cat "$NEW_RELEASE/VERSION"

log "⑥ 清理旧 release（保留最近 $KEEP 个）"
mapfile -t ALL_RELEASES < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | awk '{print $2}')
CURRENT_REAL="$(readlink -f "$CURRENT")"
kept=0
for dir in "${ALL_RELEASES[@]}"; do
  if [ "$dir" = "$CURRENT_REAL" ]; then continue; fi
  kept=$((kept + 1))
  if [ "$kept" -ge "$KEEP" ]; then
    log "   删除旧版本 $dir"
    rm -rf -- "$dir"
  fi
done
log "完成"
