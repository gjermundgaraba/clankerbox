#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

version=$(node -p 'require("../host/package.json").version')
if [[ $(cargo pkgid --locked) != *@"$version" ]]; then
  echo "Set the guest version in $PWD/Cargo.toml and Cargo.lock to the host's $version" >&2
  exit 1
fi

mkdir -p ../host/guests
build() {
  cargo build --locked --release --target-dir target --target "$1"
  local file="../host/guests/$2"
  cp "target/$1/release/clankerbox-guest" "$file"
  shasum -a 256 "$file" | cut -d ' ' -f 1 > "$file.sha256"
}

build x86_64-unknown-linux-musl linux-x64
build aarch64-unknown-linux-musl linux-arm64
if [[ $(uname -s) == Darwin ]]; then
  build aarch64-apple-darwin darwin-arm64
fi
