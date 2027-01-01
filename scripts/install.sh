#!/usr/bin/env bash
# Install a precompiled sesdbd plus the Node.js sesdb CLI. Never builds from source.
set -euo pipefail

SESDB_VERSION="${SESDB_VERSION:-0.4.0-alpha.0}"
SESDB_INSTALL_DIR="${SESDB_INSTALL_DIR:-$HOME/.sesdb/bin}"
SESDB_RELEASE_BASE="${SESDB_RELEASE_BASE:-https://github.com/agent-session-protocol/universal-session-log/releases/download/v${SESDB_VERSION}}"
SESDB_CLI_PACKAGE="${SESDB_CLI_PACKAGE:-@agent-session-protocol/sesdb@${SESDB_VERSION}}"

log() { printf 'sesdb-install: %s\n' "$*" >&2; }
fail() { printf 'sesdb-install: error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"; }

need uname
need curl
need tar
need node
need npm

case "$(uname -s)" in
  Darwin) platform="darwin" ;;
  Linux) platform="linux" ;;
  *) fail "unsupported OS $(uname -s); use the npm package on Windows" ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch="arm64" ;;
  x86_64|amd64) arch="x64" ;;
  *) fail "unsupported CPU architecture $(uname -m)" ;;
esac

target="${platform}-${arch}"
asset="sesdbd-${target}.tar.gz"
tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/sesdb-install.XXXXXX")"
cleanup() { rm -rf "$tmp_dir"; }
trap cleanup EXIT INT TERM

log "downloading precompiled ${target} daemon (${SESDB_VERSION})"
curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --retry 2 \
  "${SESDB_RELEASE_BASE}/${asset}" --output "${tmp_dir}/${asset}"
curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --retry 2 \
  "${SESDB_RELEASE_BASE}/SHA256SUMS" --output "${tmp_dir}/SHA256SUMS"

expected="$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1; exit }' "${tmp_dir}/SHA256SUMS")"
[ -n "$expected" ] || fail "release checksum manifest does not contain ${asset}"
if command -v shasum >/dev/null 2>&1; then
  actual="$(shasum -a 256 "${tmp_dir}/${asset}" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmp_dir}/${asset}" | awk '{print $1}')"
else
  fail "shasum or sha256sum is required"
fi
[ "$actual" = "$expected" ] || fail "SHA-256 mismatch for ${asset}"

mkdir -p "$SESDB_INSTALL_DIR"
chmod 700 "$SESDB_INSTALL_DIR" 2>/dev/null || true
tar -xzf "${tmp_dir}/${asset}" -C "$tmp_dir"
binary="$(find "$tmp_dir" -type f -name sesdbd -print -quit)"
[ -n "$binary" ] || fail "archive did not contain sesdbd"
install -m 755 "$binary" "${SESDB_INSTALL_DIR}/sesdbd"

log "installing ${SESDB_CLI_PACKAGE}"
npm install --global "$SESDB_CLI_PACKAGE"
log "installed sesdbd to ${SESDB_INSTALL_DIR}/sesdbd"
log "add ${SESDB_INSTALL_DIR} to PATH, then run: sesdb service install"
