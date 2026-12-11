#!/bin/bash
# 渔洲易选 数据库恢复
# 用法: restore-db.sh               列出所有备份
#       restore-db.sh latest        恢复到最近一份
#       restore-db.sh <文件名>      恢复到指定备份
set -uo pipefail

DIR=/srv/fhboss/backups/db
DB=/srv/fhboss/data/mall.sqlite

if [ $# -eq 0 ]; then
  echo "可用备份（新→旧）:"
  ls -1t "$DIR"/mall-*.sqlite 2>/dev/null | while read -r f; do
    printf "  %-28s %6s  %s\n" "$(basename "$f")" "$(du -h "$f" | cut -f1)" "$(stat -c %y "$f" | cut -d. -f1)"
  done
  echo
  echo "用法: $0 latest   或   $0 <文件名>"
  exit 0
fi

SRC=$1
[ "$SRC" = "latest" ] && SRC=$(ls -1t "$DIR"/mall-*.sqlite 2>/dev/null | head -1)
[ -f "$SRC" ] || SRC="$DIR/$SRC"

if [ ! -f "$SRC" ]; then echo "✗ 找不到备份文件: $1"; exit 1; fi

echo "即将恢复:"
echo "  备份   : $SRC"
echo "  目标   : $DB"
echo "  备份内 : $(sqlite3 "$SRC" 'select count(*) from entities;' 2>/dev/null) 个实体"
echo "  当前线上: $(sqlite3 "$DB" 'select count(*) from entities;' 2>/dev/null) 个实体"
echo

if [ ! -t 0 ]; then
  echo "✗ 非交互环境，已终止（防止误恢复）。请在 SSH 或宝塔终端里执行。"
  exit 1
fi
read -r -p "确认覆盖线上数据库？输入 YES 继续: " ok
[ "$ok" = "YES" ] || { echo "已取消"; exit 1; }

# 恢复前先校验备份可用
if [ "$(sqlite3 "$SRC" 'PRAGMA integrity_check;' 2>&1)" != "ok" ]; then
  echo "✗ 备份文件完整性校验失败，已终止"
  exit 1
fi

SAFE="$DB.before-restore-$(date +%Y%m%d-%H%M%S)"

echo "→ 停止服务"
systemctl stop fhboss
echo "→ 保存当前库: $SAFE"
cp -p "$DB" "$SAFE"
echo "→ 写入备份"
cp "$SRC" "$DB"
chown fhboss:fhboss "$DB"
chmod 644 "$DB"
rm -f "$DB-wal" "$DB-shm"
echo "→ 启动服务"
systemctl start fhboss
sleep 3

if systemctl is-active --quiet fhboss; then
  echo "✓ 服务已启动"
else
  echo "✗ 服务启动失败，请执行: journalctl -u fhboss -n 50"
  exit 1
fi

code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5198/api/health --max-time 8)
echo "✓ 健康检查: HTTP $code"
echo "恢复完成。如需回退，原库保存在: $SAFE"
