#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# relay 不内嵌前端资源：build.rs 只属于 wedit 包，-p wedit-relay 不触发 web 构建，无需 bun。
cargo build --release --locked -p wedit-relay --target-dir target

bin="$HOME/.local/bin"
mkdir -p "$bin"
tmp=$(mktemp "$bin/.wedit-relay.XXXXXX")
trap 'rm -f "$tmp"' EXIT
install -m 755 target/release/wedit-relay "$tmp"
mv -f "$tmp" "$bin/wedit-relay"
echo "已更新 $bin/wedit-relay"