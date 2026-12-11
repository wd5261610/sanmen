#!/bin/bash
# 渔洲易选 数据库每日备份
# 用法: backup-db.sh            正常备份
#       backup-db.sh --check    只校验最新一份备份
set -uo pipefail

DB=/srv/fhboss/data/mall.sqlite
DIR=/srv/fhboss/backups/db
LOG=/srv/fhboss/logs/backup.log
KEEP=14
STAMP=$(date +%Y%m%d-%H%M%S)

mkdir -p "$DIR" "$(dirname "$LOG")"

log() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }

# 只校验模式
if [ "${1:-}" = "--check" ]; then
  latest=$(ls -1t "$DIR"/mall-*.sqlite 2>/dev/null | head -1)
  if [ -z "$latest" ]; then log "校验失败：没有任何备份文件"; exit 1; fi
  ok=$(sqlite3 "$latest" "PRAGMA integrity_check;" 2>&1)
  cnt=$(sqlite3 "$latest" "select count(*) from entities;" 2>&1)
  echo "文件: $latest"
  echo "完整性: $ok"
  echo "实体数: $cnt"
  [ "$ok" = "ok" ] && exit 0 || exit 1
fi

log "===== 开始备份 ====="

# 源库检查
if [ ! -f "$DB" ]; then log "失败：找不到 $DB"; exit 1; fi

OUT="$DIR/mall-$STAMP.sqlite"

# SQLite 官方在线备份：一致性快照，不中断 fhboss 服务
if ! sqlite3 "$DB" ".backup '$OUT'" 2>>"$LOG"; then
  log "失败：.backup 执行出错"
  rm -f "$OUT"
  exit 1
fi

# 完整性校验
RESULT=$(sqlite3 "$OUT" "PRAGMA integrity_check;" 2>&1)
if [ "$RESULT" != "ok" ]; then
  log "失败：完整性校验不通过 -> $RESULT"
  rm -f "$OUT"
  exit 1
fi

# 行数比对（源库 vs 备份）
SRC=$(sqlite3 "$DB" "select count(*) from entities;" 2>/dev/null)
DST=$(sqlite3 "$OUT" "select count(*) from entities;" 2>/dev/null)
if [ -z "$DST" ] || [ "$SRC" != "$DST" ]; then
  log "失败：数据不一致 源entities=$SRC 备份entities=$DST"
  rm -f "$OUT"
  exit 1
fi

SIZE=$(du -h "$OUT" | cut -f1)
log "成功：$OUT ($SIZE, entities=$DST)"

# 只保留最近 KEEP 份
ls -1t "$DIR"/mall-*.sqlite 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
  rm -f "$old"
  log "清理旧备份：$(basename "$old")"
done

log "当前保留 $(ls -1 "$DIR"/mall-*.sqlite 2>/dev/null | wc -l) 份，占用 $(du -sh "$DIR" 2>/dev/null | cut -f1)"
