#!/bin/sh
# Install wedit from GitHub Releases (Linux musl static binary & macOS).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/ivanusong/web-editor-cli/master/scripts/install.sh | sh
#
# Environment variables:
#   WEDIT_INSTALL_DIR  Destination directory (default: ~/.local/bin)
#   WEDIT_VERSION      Specific version tag, e.g. v0.5.0 or 0.5.0 (default: latest)
#   WEDIT_BASE_URL     Override release base URL (default: https://github.com/ivanusong/web-editor-cli/releases)

set -eu

REPO="ivanusong/web-editor-cli"
BIN_NAME="wedit"
INSTALL_DIR="${WEDIT_INSTALL_DIR:-${HOME}/.local/bin}"
BASE_URL="${WEDIT_BASE_URL:-https://github.com/${REPO}/releases}"

say() {
  printf '%s\n' "$*"
}

err() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || err "required command not found: $1"
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 1 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    err "curl or wget is required to download ${BIN_NAME}"
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    return 1
  fi
}

detect_target() {
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$arch" in
    x86_64 | amd64) arch="x86_64" ;;
    aarch64 | arm64) arch="aarch64" ;;
    *) err "unsupported CPU architecture: ${arch}" ;;
  esac

  case "$os" in
    Linux) printf '%s-unknown-linux-musl\n' "$arch" ;;
    Darwin) printf '%s-apple-darwin\n' "$arch" ;;
    *) err "unsupported OS: ${os}" ;;
  esac
}

main() {
  need_cmd uname
  need_cmd tar
  need_cmd awk
  need_cmd mktemp

  target="$(detect_target)"
  archive="${BIN_NAME}-${target}.tar.gz"

  if [ -n "${WEDIT_VERSION:-}" ]; then
    case "$WEDIT_VERSION" in
      v*) tag="$WEDIT_VERSION" ;;
      *) tag="v${WEDIT_VERSION}" ;;
    esac
    download_prefix="${BASE_URL}/download/${tag}"
  else
    download_prefix="${BASE_URL}/latest/download"
  fi

  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' EXIT INT TERM

  say "Downloading ${archive}..."
  download "${download_prefix}/${archive}" "${tmpdir}/${archive}"
  download "${download_prefix}/SHA256SUMS.txt" "${tmpdir}/SHA256SUMS.txt"

  expected_sha="$(awk -v name="$archive" '$2 == name { print $1; exit }' "${tmpdir}/SHA256SUMS.txt")"
  [ -n "$expected_sha" ] || err "checksum for ${archive} not found in SHA256SUMS.txt"

  if actual_sha="$(sha256_file "${tmpdir}/${archive}")"; then
    [ "$actual_sha" = "$expected_sha" ] || err "SHA256 mismatch for ${archive} (expected ${expected_sha}, got ${actual_sha})"
  else
    say "Warning: sha256sum/shasum not found; skipping checksum verification."
  fi

  tar -xzf "${tmpdir}/${archive}" -C "$tmpdir"
  [ -f "${tmpdir}/${BIN_NAME}" ] || err "archive did not contain ${BIN_NAME}"

  mkdir -p "$INSTALL_DIR"
  chmod 755 "${tmpdir}/${BIN_NAME}"
  # Atomic replace inside target dir avoids ETXTBSY when updating a running binary on Linux.
  tmp_dest="${INSTALL_DIR}/.${BIN_NAME}.tmp.$$"
  cp "${tmpdir}/${BIN_NAME}" "$tmp_dest"
  chmod 755 "$tmp_dest"
  mv -f "$tmp_dest" "${INSTALL_DIR}/${BIN_NAME}"

  version_out="$("${INSTALL_DIR}/${BIN_NAME}" --version 2>/dev/null || true)"
  say "Installed ${version_out:-$BIN_NAME} to ${INSTALL_DIR}/${BIN_NAME}"

  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      say ""
      say "Add ${INSTALL_DIR} to your PATH to run '${BIN_NAME}' directly:"
      say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
      ;;
  esac
}

main "$@"
