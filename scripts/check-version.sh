#!/usr/bin/env bash
# 渔洲易选 · 线上版本体检（在服务器上运行，一条命令看全部）
#
# 用法：
#   sudo /srv/fhboss/scripts/check-version.sh          # 看版本 + 校验
#   sudo /srv/fhboss/scripts/check-version.sh --brief  # 只看版本号
#
# 退出码：0 一致 / 1 文件被改动过 / 2 缺 VERSION

set -uo pipefail

APP_ROOT="/srv/fhboss"
NODE_BIN="/opt/fhboss-node/bin/node"
CURRENT="$APP_ROOT/current"
BRIEF=0
[ "${1:-}" = "--brief" ] && BRIEF=1

if [ ! -f "$CURRENT/VERSION" ]; then
  echo "✗ 没有找到 $CURRENT/VERSION（该版本发布时未打标）" >&2
  exit 2
fi

if [ "$BRIEF" -eq 1 ]; then
  grep -E '^(version|commit|deployed_at)=' "$CURRENT/VERSION" | sed 's/^/  /'
  exit 0
fi

echo "当前指向   $(readlink -f "$CURRENT")"
echo "VERSION    $CURRENT/VERSION"
echo
sed 's/^/  /' "$CURRENT/VERSION"
echo

echo "一致性校验"
"$NODE_BIN" --experimental-sqlite "$CURRENT/scripts/version-info.mjs" --verify "$CURRENT/VERSION" 2>&1 \
  | grep -v 'ExperimentalWarning\|trace-warnings\|--experimental-sqlite' \
  | sed 's/^/  /'
exit "${PIPESTATUS[0]}"
