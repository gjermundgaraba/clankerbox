#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

version=$(<clankermux.version)
release="https://github.com/gjermundgaraba/clankermux/releases/download/v$version"

mkdir -p ../host/guests
package_binary() {
  local file=$2
  cp "$1" "$file.$$"
  shasum -a 256 "$file.$$" | cut -d ' ' -f 1 > "$file.sha256.$$"
  mv "$file.$$" "$file"
  mv "$file.sha256.$$" "$file.sha256"
}

build() {
  local target=$1 file="../host/guests/$2" sha=$3
  cargo build --locked --release --target-dir target --target "$target"
  package_binary "target/$target/release/clankerbox-guest" "$file"
  package_binary "target/$target/release/clankerbox-gate" "$file-gate"

  local mux="$file-clankermux"
  if [[ ! -f "$mux" ]] || ! echo "$sha  $mux" | shasum -a 256 -cs; then
    local tmp="target/clankermux.$$"
    curl -fsSL --retry 3 "$release/clankermux-$version-${target/musl/gnu}" -o "$tmp"
    echo "$sha  $tmp" | shasum -a 256 -c
    chmod 755 "$tmp"
    mv "$tmp" "$mux"
  fi
  echo "$sha" > "$mux.sha256.$$"
  mv "$mux.sha256.$$" "$mux.sha256"
}

build x86_64-unknown-linux-musl linux-x64 2d563a3ffaf3a9df91f18e05a3e260abb196edf27cf2d709418131e141b17e9f
build aarch64-unknown-linux-musl linux-arm64 6d1c5bff6f3c0f75041c10f62b0ce49636b7c5ce8a80a790502f9e6ee0c2c695
if [[ $(uname -s) == Darwin ]]; then
  build aarch64-apple-darwin darwin-arm64 1cb92a3c9407cffd0f0dd5ac267569022852465880cc370852876710b13d2e9d
fi
