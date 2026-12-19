#!/usr/bin/env bash
# Idempotently deploy the Cloudflare Workers wedit relay. Sets a random RELAY_TOKEN by default;
# --public enables open registration with a 1-hour tunnel TTL (removing any existing token),
# --rotate replaces the token, --name <worker>, --domain <host> binds a Custom Domain in the same account,
# and --ttl <seconds> overrides the maximum tunnel lifetime.
set -euo pipefail

PUBLIC=0
ROTATE=0
NAME=""
DOMAIN=""
TTL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --public) PUBLIC=1 ;;
    --rotate) ROTATE=1 ;;
    --name)
      [ $# -ge 2 ] || { echo "--name requires a value" >&2; exit 1; }
      NAME="$2"
      shift
      ;;
    --name=*) NAME="${1#--name=}" ;;
    --domain)
      [ $# -ge 2 ] || { echo "--domain requires a value" >&2; exit 1; }
      DOMAIN="$2"
      shift
      ;;
    --domain=*) DOMAIN="${1#--domain=}" ;;
    --ttl)
      [ $# -ge 2 ] || { echo "--ttl requires a value" >&2; exit 1; }
      TTL="$2"
      shift
      ;;
    --ttl=*) TTL="${1#--ttl=}" ;;
    -h|--help)
      sed -n '2,5p' "$0" | sed 's/^# //'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
  shift
done
if [ -n "$TTL" ] && ! [[ "$TTL" =~ ^[0-9]+$ ]]; then
  echo "--ttl requires a non-negative integer" >&2
  exit 1
fi
if [ "$PUBLIC" = 1 ] && [ "$ROTATE" = 1 ]; then
  echo "--public and --rotate cannot be used together" >&2
  exit 1
fi
if [ "$PUBLIC" = 1 ] && [ -z "$TTL" ]; then
  TTL=3600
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
  echo "Not logged in to Cloudflare; starting login..."
  "${WRANGLER[@]}" login
fi

NAME_ARGS=()
if [ -n "$NAME" ]; then
  NAME_ARGS=(--name "$NAME")
fi
WORKER_NAME="${NAME:-$(sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' wrangler.jsonc | head -n 1)}"
WORKER_NAME="${WORKER_NAME:-wedit-relay}"
DEPLOY_ARGS=("${NAME_ARGS[@]}")
if [ -n "$TTL" ]; then
  DEPLOY_ARGS+=(--var "MAX_TUNNEL_SECONDS:$TTL")
fi
if [ -n "$DOMAIN" ]; then
  DEPLOY_ARGS+=(--domain "$DOMAIN")
fi

set +e
DEPLOY_OUT="$("${WRANGLER[@]}" deploy "${DEPLOY_ARGS[@]}" 2>&1)"
DEPLOY_STATUS=$?
set -e
printf '%s\n' "$DEPLOY_OUT"
[ "$DEPLOY_STATUS" -eq 0 ] || exit "$DEPLOY_STATUS"

if [ -n "$DOMAIN" ]; then
  RELAY_URL="https://${DOMAIN}"
else
  RELAY_URL="$(
    printf '%s\n' "$DEPLOY_OUT" \
      | sed -r 's/\x1b\[[0-9;]*m//g' \
      | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' \
      | tail -n 1 || true
  )"
  [ -n "$RELAY_URL" ] || RELAY_URL="https://${WORKER_NAME}.workers.dev"
fi

has_token() {
  "${WRANGLER[@]}" secret list "${NAME_ARGS[@]}" --format json 2>/dev/null \
    | grep -q '"name"[[:space:]]*:[[:space:]]*"RELAY_TOKEN"'
}

NEW_TOKEN=""
if [ "$PUBLIC" = 1 ]; then
  if has_token; then
    printf 'y\n' | "${WRANGLER[@]}" secret delete RELAY_TOKEN "${NAME_ARGS[@]}" >/dev/null
    echo "Deleted RELAY_TOKEN; this relay now allows open registration."
  else
    echo "This relay allows open registration (no RELAY_TOKEN set)."
  fi
elif [ "$ROTATE" = 1 ] || ! has_token; then
  NEW_TOKEN="$(openssl rand -hex 24)"
  printf '%s' "$NEW_TOKEN" | "${WRANGLER[@]}" secret put RELAY_TOKEN "${NAME_ARGS[@]}" >/dev/null
  echo "Set a new RELAY_TOKEN."
fi

echo
echo "Add or update this entry at the end of ~/.config/wedit/config.toml (remove legacy relay/relay_token):"
echo "[[relays]]"
echo "url = \"${RELAY_URL}\""
if [ -n "$NEW_TOKEN" ]; then
  echo "token = \"${NEW_TOKEN}\""
elif [ "$PUBLIC" = 0 ]; then
  echo "# RELAY_TOKEN already exists and was not rotated (existing secrets cannot be read back); pass --rotate to replace it"
fi
