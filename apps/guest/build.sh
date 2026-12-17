#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

mkdir -p ../host/guests
build() {
  cargo build --locked --release --target-dir target --target "$1"
  local file="../host/guests/$2"
  cp "target/$1/release/clankerbox-guest" "$file.$$"
  shasum -a 256 "$file.$$" | cut -d ' ' -f 1 > "$file.sha256.$$"
  mv "$file.$$" "$file"
  mv "$file.sha256.$$" "$file.sha256"
}

build x86_64-unknown-linux-musl linux-x64
build aarch64-unknown-linux-musl linux-arm64
if [[ $(uname -s) == Darwin ]]; then
  build aarch64-apple-darwin darwin-arm64
fi
