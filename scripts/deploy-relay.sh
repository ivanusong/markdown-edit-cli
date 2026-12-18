#!/usr/bin/env bash
# 幂等部署 Cloudflare Workers 版 wedit 中继。默认设置随机 RELAY_TOKEN；
# --public 开放注册（删除已有令牌），--rotate 强制换新令牌，--name <worker名>。
set -euo pipefail

PUBLIC=0
ROTATE=0
NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --public) PUBLIC=1 ;;
    --rotate) ROTATE=1 ;;
    --name)
      [ $# -ge 2 ] || { echo "--name 需要参数" >&2; exit 1; }
      NAME="$2"
      shift
      ;;
    --name=*) NAME="${1#--name=}" ;;
    -h|--help)
      sed -n '2,3p' "$0" | sed 's/^# //'
      exit 0
      ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
  shift
done
if [ "$PUBLIC" = 1 ] && [ "$ROTATE" = 1 ]; then
  echo "--public 与 --rotate 不能同时使用" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/relay-worker"

if command -v bun >/dev/null 2>&1; then
  WRANGLER=(bunx wrangler)
  bun install
else
  WRANGLER=(npx --yes wrangler)
  npm install
fi

if ! "${WRANGLER[@]}" whoami >/dev/null 2>&1; then
  echo "尚未登录 Cloudflare，开始登录..."
  "${WRANGLER[@]}" login
fi

NAME_ARGS=()
if [ -n "$NAME" ]; then
  NAME_ARGS=(--name "$NAME")
fi
WORKER_NAME="${NAME:-$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' wrangler.jsonc | head -n 1)}"
WORKER_NAME="${WORKER_NAME:-wedit-relay}"

set +e
DEPLOY_OUT="$("${WRANGLER[@]}" deploy "${NAME_ARGS[@]}" 2>&1)"
DEPLOY_STATUS=$?
set -e
printf '%s\n' "$DEPLOY_OUT"
[ "$DEPLOY_STATUS" -eq 0 ] || exit "$DEPLOY_STATUS"

RELAY_URL="$(
  printf '%s\n' "$DEPLOY_OUT" \
    | sed -r 's/\x1b\[[0-9;]*m//g' \
    | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' \
    | tail -n 1 || true
)"
[ -n "$RELAY_URL" ] || RELAY_URL="https://${WORKER_NAME}.workers.dev"

has_token() {
  "${WRANGLER[@]}" secret list "${NAME_ARGS[@]}" --format json 2>/dev/null \
    | grep -q '"name"[[:space:]]*:[[:space:]]*"RELAY_TOKEN"'
}

NEW_TOKEN=""
if [ "$PUBLIC" = 1 ]; then
  if has_token; then
    printf 'y\n' | "${WRANGLER[@]}" secret delete RELAY_TOKEN "${NAME_ARGS[@]}" >/dev/null
    echo "已删除 RELAY_TOKEN，实例为公开开放注册。"
  else
    echo "实例为公开开放注册（未设置 RELAY_TOKEN）。"
  fi
elif [ "$ROTATE" = 1 ] || ! has_token; then
  NEW_TOKEN="$(openssl rand -hex 24)"
  printf '%s' "$NEW_TOKEN" | "${WRANGLER[@]}" secret put RELAY_TOKEN "${NAME_ARGS[@]}" >/dev/null
  echo "已设置新的 RELAY_TOKEN。"
fi

echo
echo "在 ~/.config/wedit/config.toml 中加入："
echo "relay = \"${RELAY_URL}\""
if [ -n "$NEW_TOKEN" ]; then
  echo "relay_token = \"${NEW_TOKEN}\""
elif [ "$PUBLIC" = 0 ]; then
  echo "# RELAY_TOKEN 已存在且未轮换，无法读回旧令牌；需要新令牌请加 --rotate"
fi
