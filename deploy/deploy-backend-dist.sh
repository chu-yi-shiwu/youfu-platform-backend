#!/usr/bin/env bash
# 后端 dist 安全部署：校验包结构 -> 备份 -> 替换 -> 重启 -> 健康检查 -> 失败自动回滚。
# 用法：deploy-backend-dist.sh <be-dist.tar.gz>
set -euo pipefail

TARBALL="${1:?usage: deploy-backend-dist.sh <tar.gz>}"
APP_DIR="${APP_DIR:-/opt/youfu/backend}"
SERVICE="${SERVICE:-youfu-backend}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:4001/health/ready}"
BACKUP_ROOT="${BACKUP_ROOT:-/opt/youfu/backups}"

if [ ! -f "$TARBALL" ]; then
  echo "missing tarball: $TARBALL" >&2
  exit 1
fi
if ! tar -tzf "$TARBALL" | grep -x 'dist/server.js' >/dev/null; then
  echo "refuse: tarball must contain dist/server.js" >&2
  exit 1
fi
if [ ! -d "$APP_DIR/dist" ]; then
  echo "refuse: $APP_DIR/dist does not exist" >&2
  exit 1
fi

ts="$(date +%Y%m%dT%H%M%S)"
mkdir -p "$BACKUP_ROOT"
backup="$BACKUP_ROOT/backend-dist-$ts"
cp -a "$APP_DIR/dist" "$backup"

rollback() {
  echo "rollback -> $backup" >&2
  rm -rf "$APP_DIR/dist"
  cp -a "$backup" "$APP_DIR/dist"
  systemctl restart "$SERVICE" || true
}

rm -rf "$APP_DIR/dist"
tar -xzf "$TARBALL" -C "$APP_DIR"
systemctl restart "$SERVICE"

ok=0
for _ in $(seq 1 20); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 1
done
if [ "$ok" -ne 1 ]; then
  echo "health check failed; rolling back" >&2
  rollback
  exit 1
fi
echo "deployed; backup=$backup; health=ready"
